package com.meridian.hr.diosc;

import com.fasterxml.jackson.databind.ObjectMapper;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.stereotype.Component;

import javax.crypto.Mac;
import javax.crypto.spec.SecretKeySpec;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.time.Duration;
import java.time.Instant;
import java.util.Base64;
import java.util.Map;
import java.util.Optional;
import java.util.UUID;

/**
 * Mints and verifies the <b>assistant grant</b> — a short-lived, audience-bound,
 * scoped delegation token Meridian hands the Dioschub assistant instead of a copy
 * of the user's live session cookie.
 *
 * <p>Why a grant and not the cookie: forwarding the raw {@code meridian_device}
 * cookie hands the assistant an unscoped, 7-day bearer credential that IS the
 * user's browser session — a stolen copy is full account takeover. The grant is
 * strictly better: it is
 * <ul>
 *   <li><b>short-lived</b> (minted per bind, {@code exp});</li>
 *   <li><b>audience-bound</b> ({@code aud=meridian-assistant}) so it can only be
 *       presented on the machine-auth header path — never replayed as a browser
 *       cookie;</li>
 *   <li><b>scoped</b> ({@code scope}) so the AI actor gets less authority than the
 *       human, enforced server-side on top of RBAC;</li>
 *   <li><b>revocable</b> ({@code jti});</li>
 *   <li><b>unforgeable</b> — HMAC-signed with a secret only Meridian holds. The
 *       adapter and the hub are blind couriers; neither can mint or read it.</li>
 * </ul>
 *
 * <p>Hand-rolled HS256 (no JWT dependency) keeps the sample self-contained and
 * makes the "a signed grant is just header.payload.signature" lesson explicit.
 */
@Component
public class AssistantGrant {

    private static final Logger log = LoggerFactory.getLogger(AssistantGrant.class);

    /** The only audience this grant is valid for — the machine-auth header path. */
    public static final String AUDIENCE = "meridian-assistant";

    private static final String HEADER_B64 =
            base64Url("{\"alg\":\"HS256\",\"typ\":\"JWT\"}".getBytes(StandardCharsets.UTF_8));

    private final DioscProperties props;
    private final ObjectMapper mapper = new ObjectMapper();

    public AssistantGrant(DioscProperties props) {
        this.props = props;
    }

    /** The verified, trusted claims carried by a grant. */
    public record Claims(String userId, String deviceId, String scope) {}

    /** Mint a grant for {@code userId} acting in {@code deviceId}'s sandbox, with {@code scope}. */
    public String mint(String userId, String deviceId, String scope, Duration ttl) {
        long exp = Instant.now().plus(ttl).getEpochSecond();
        Map<String, Object> claims = Map.of(
                "sub", userId,
                "dev", deviceId,
                "scope", scope,
                "aud", AUDIENCE,
                "iat", Instant.now().getEpochSecond(),
                "exp", exp,
                "jti", UUID.randomUUID().toString());
        String payload;
        try {
            payload = base64Url(mapper.writeValueAsBytes(claims));
        } catch (Exception e) {
            throw new IllegalStateException("could not serialize grant claims", e);
        }
        String signingInput = HEADER_B64 + "." + payload;
        return signingInput + "." + base64Url(hmac(signingInput));
    }

    /**
     * Verify a grant: signature (constant-time), audience, and expiry. Returns the
     * trusted claims, or empty on any failure. Never throws on bad input — a bad
     * grant is an auth failure, not a crash.
     */
    public Optional<Claims> verify(String token) {
        if (token == null || token.isBlank()) return Optional.empty();
        String[] parts = token.split("\\.");
        if (parts.length != 3) return Optional.empty();
        String signingInput = parts[0] + "." + parts[1];

        // Constant-time signature check before trusting any claim.
        byte[] expected = hmac(signingInput);
        byte[] actual;
        try {
            actual = Base64.getUrlDecoder().decode(parts[2]);
        } catch (IllegalArgumentException e) {
            return Optional.empty();
        }
        if (!MessageDigest.isEqual(expected, actual)) return Optional.empty();

        try {
            Map<?, ?> claims = mapper.readValue(Base64.getUrlDecoder().decode(parts[1]), Map.class);
            if (!AUDIENCE.equals(claims.get("aud"))) return Optional.empty();
            Object exp = claims.get("exp");
            if (!(exp instanceof Number) || ((Number) exp).longValue() < Instant.now().getEpochSecond()) {
                return Optional.empty();
            }
            Object sub = claims.get("sub");
            Object dev = claims.get("dev");
            Object scope = claims.get("scope");
            if (!(sub instanceof String) || !(dev instanceof String)) return Optional.empty();
            return Optional.of(new Claims((String) sub, (String) dev,
                    scope instanceof String ? (String) scope : ""));
        } catch (Exception e) {
            return Optional.empty();
        }
    }

    private byte[] hmac(String signingInput) {
        String secret = props.getGrantSecret();
        if (secret == null || secret.isBlank()) {
            // Fail loud in logs, but keep a deterministic dev fallback so local runs work.
            log.error("MERIDIAN_DIOSC_GRANT_SECRET not set — using an insecure dev fallback");
            secret = "dev-insecure-meridian-grant-secret";
        }
        try {
            Mac mac = Mac.getInstance("HmacSHA256");
            mac.init(new SecretKeySpec(secret.getBytes(StandardCharsets.UTF_8), "HmacSHA256"));
            return mac.doFinal(signingInput.getBytes(StandardCharsets.UTF_8));
        } catch (Exception e) {
            throw new IllegalStateException("HMAC failed", e);
        }
    }

    private static String base64Url(byte[] bytes) {
        return Base64.getUrlEncoder().withoutPadding().encodeToString(bytes);
    }
}
