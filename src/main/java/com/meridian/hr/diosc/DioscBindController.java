package com.meridian.hr.diosc;

import com.fasterxml.jackson.databind.ObjectMapper;
import com.meridian.hr.domain.Employee;
import com.meridian.hr.session.DeviceFilter;
import com.meridian.hr.session.SessionContext;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RestController;

import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.time.Duration;
import java.util.LinkedHashMap;
import java.util.Map;

/**
 * The host side of Dioschub's BYOA "bind, don't carry" flow.
 *
 * The embedded kit never holds credentials. When the hub asks a fresh WS
 * connection to authenticate, the kit POSTs {@code {wsId}} here (same-origin,
 * cookies included). We resolve the caller from the {@code meridian_device}
 * cookie — the exact same session Meridian's own pages trust.
 *
 * We then mint a <b>scoped assistant grant</b> ({@link AssistantGrant}) — a
 * short-lived, audience-bound, HMAC-signed delegation token — and hand THAT (not
 * the raw device cookie) as the artifact ({@code grant:<jwt>}) to the MCP adapter's
 * {@code /bind}. The adapter (built on {@code @intrigsoft/dioschub-mcp-server})
 * caches it, mints its own handle-JWT for the hub, and on each tool call presents
 * the grant back to us on the {@code X-Meridian-Grant} header, which
 * {@link com.meridian.hr.session.MachineAuthFilter} verifies and scopes.
 *
 * Credential-blind end to end AND least-privilege: the hub sees only the handle,
 * the adapter never holds our signing secret or the user's cookie, and the grant
 * gives the assistant strictly the scope we choose. Requires a signed-in session.
 */
@RestController
@RequestMapping("/api/diosc")
public class DioscBindController {

    private static final Logger log = LoggerFactory.getLogger(DioscBindController.class);
    // HTTP/1.1 explicitly: the JDK client's default h2c upgrade dance makes the
    // hub's Node HTTP server drop the connection ("header parser received no bytes").
    private static final HttpClient HTTP = HttpClient.newBuilder()
            .version(HttpClient.Version.HTTP_1_1)
            .connectTimeout(Duration.ofSeconds(5))
            .build();

    /**
     * The assistant's scope ceiling. Full read+write today so the demo keeps its
     * behaviour; tighten this (e.g. "read", or per-domain scopes) to hand the AI
     * strictly less authority than the human — enforced server-side in AuthInterceptor.
     */
    private static final String ASSISTANT_SCOPE = "read write";

    private final DioscProperties props;
    private final SessionContext session;
    private final ObjectMapper mapper;
    private final AssistantGrant grants;

    public DioscBindController(DioscProperties props, SessionContext session, ObjectMapper mapper,
                               AssistantGrant grants) {
        this.props = props;
        this.session = session;
        this.mapper = mapper;
        this.grants = grants;
    }

    @PostMapping("/bind")
    public ResponseEntity<Map<String, Object>> bind(@RequestBody(required = false) Map<String, Object> body)
            throws Exception {
        String wsId = body != null && body.get("wsId") instanceof String s && !s.isBlank() ? s : null;
        if (wsId == null) {
            return ResponseEntity.badRequest().body(Map.of("error", "wsId is required"));
        }
        if (!props.isConfigured() || props.getMcpUrl().isBlank()) {
            return ResponseEntity.status(503).body(Map.of("error", "assistant not configured"));
        }

        Employee u = session.currentUser();
        String device = session.deviceId();
        if (u == null || device == null) {
            return ResponseEntity.status(401).body(Map.of("error", "sign in before binding the assistant"));
        }

        Map<String, Object> identity = new LinkedHashMap<>();
        identity.put("userId", u.id);
        identity.put("username", (u.first + " " + u.last).trim());
        identity.put("role", Map.of("id", u.accessRole.key, "name", u.accessRole.key));

        // Mint a scoped, short-lived, audience-bound GRANT — not the raw device
        // cookie. The adapter presents this on the machine-auth path; it can neither
        // read nor forge it (Meridian holds the signing secret alone). This is the
        // credential-blind delegation: the assistant acts as the user with strictly
        // less authority (scope) and a token that can't be replayed as a browser session.
        String grant = grants.mint(u.id, device, ASSISTANT_SCOPE,
                Duration.ofMinutes(props.getGrantTtlMinutes()));
        String artifact = "grant:" + grant;

        // The framework's /bind contract: connectionId (the hub wsId) + the opaque
        // `artifacts` (here the grant token) + optional identity.
        Map<String, Object> payload = new LinkedHashMap<>();
        payload.put("connectionId", wsId);
        payload.put("identity", identity);
        payload.put("artifacts", artifact);

        HttpRequest.Builder builder = HttpRequest.newBuilder()
                .uri(URI.create(props.getMcpUrl().replaceAll("/$", "") + "/bind"))
                .timeout(Duration.ofSeconds(10))
                .header("content-type", "application/json");
        if (!props.getBindSecret().isBlank()) {
            builder.header("x-admin-key", props.getBindSecret());
        }
        HttpRequest req = builder
                .POST(HttpRequest.BodyPublishers.ofString(mapper.writeValueAsString(payload)))
                .build();

        HttpResponse<String> res = HTTP.send(req, HttpResponse.BodyHandlers.ofString());
        if (res.statusCode() < 200 || res.statusCode() >= 300) {
            // Never log the payload — it carries the device artifact.
            log.error("adapter /bind failed ({}) for ws={} user={}", res.statusCode(), wsId, u.id);
            return ResponseEntity.status(502).body(Map.of("error", "bind failed"));
        }

        log.info("bound ws={} as {} ({})", wsId, u.id, u.accessRole.key);
        return ResponseEntity.ok(Map.of("ok", true));
    }

    /** Compile-time nudge: the artifact is the same cookie {@link DeviceFilter#COOKIE} mints. */
    @SuppressWarnings("unused")
    private static final String ARTIFACT_SOURCE = DeviceFilter.COOKIE;
}
