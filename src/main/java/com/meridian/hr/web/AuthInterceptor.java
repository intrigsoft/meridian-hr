package com.meridian.hr.web;

import com.meridian.hr.session.SessionContext;
import jakarta.servlet.http.HttpServletRequest;
import jakarta.servlet.http.HttpServletResponse;
import org.springframework.stereotype.Component;
import org.springframework.web.servlet.HandlerInterceptor;

import java.util.Arrays;

/**
 * Gates every non-public request. Humans: signed-in or redirect to /login.
 * The assistant (grant path): signed-in AND within the granted scope — a
 * least-privilege ceiling ON TOP OF the user's own RBAC. A scope violation is a
 * terminal 403 (the adapter maps it to a non-recoverable forbidden error, never a
 * re-auth loop). Public paths are excluded in {@link WebConfig}.
 */
@Component
public class AuthInterceptor implements HandlerInterceptor {

    private final SessionContext session;

    public AuthInterceptor(SessionContext session) {
        this.session = session;
    }

    @Override
    public boolean preHandle(HttpServletRequest request, HttpServletResponse response, Object handler) throws Exception {
        if (!session.isSignedIn()) {
            response.sendRedirect(request.getContextPath() + "/login");
            return false;
        }

        // Scope ceiling for the assistant only. Coarse read/write today (extend to
        // per-domain scopes as needed); safe GET/HEAD need `read`, mutations `write`.
        if (session.isMachine()) {
            String method = request.getMethod();
            boolean mutating = !("GET".equalsIgnoreCase(method) || "HEAD".equalsIgnoreCase(method));
            String needed = mutating ? "write" : "read";
            if (!hasScope(session.machineScope(), needed)) {
                response.sendError(403, "assistant scope '" + needed + "' not granted");
                return false;
            }
        }
        return true;
    }

    private static boolean hasScope(String scope, String needed) {
        return scope != null && Arrays.asList(scope.trim().split("\\s+")).contains(needed);
    }
}
