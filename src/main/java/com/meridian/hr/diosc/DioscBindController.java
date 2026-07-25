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
 * OAuth-style broker flow (MCP spec 2025-11-25): the app does NOT talk to the
 * hub, and the device cookie never reaches it. We hand identity + the artifact
 * ({@code session:<meridian_device>}) to the MCP adapter's {@code /bind} — the
 * adapter is built on {@code @intrigsoft/dioschub-mcp-server}, which caches the
 * artifact, mints an audience-bound handle-JWT referencing it, and registers that
 * handle with the hub. On each tool call the framework validates the handle and
 * exchanges it for the cached artifact — credential-blind end to end. Requires a
 * signed-in Meridian session.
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

    private final DioscProperties props;
    private final SessionContext session;
    private final ObjectMapper mapper;

    public DioscBindController(DioscProperties props, SessionContext session, ObjectMapper mapper) {
        this.props = props;
        this.session = session;
        this.mapper = mapper;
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

        // The artifact names WHICH session to act as; the adapter turns it into a JWT.
        Map<String, Object> identity = new LinkedHashMap<>();
        identity.put("userId", u.id);
        identity.put("username", (u.first + " " + u.last).trim());
        identity.put("role", Map.of("id", u.accessRole.key, "name", u.accessRole.key));
        String artifact = "session:" + device;

        // The framework's /bind contract: connectionId (the hub wsId) + the opaque
        // `artifacts` (here the session:<device> string) + optional identity.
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
