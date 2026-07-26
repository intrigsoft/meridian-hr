package com.meridian.hr.session;

import com.meridian.hr.diosc.AssistantGrant;
import com.meridian.hr.workspace.Workspace;
import com.meridian.hr.workspace.WorkspaceStore;
import jakarta.servlet.FilterChain;
import jakarta.servlet.ServletException;
import jakarta.servlet.http.HttpServletRequest;
import jakarta.servlet.http.HttpServletResponse;
import org.springframework.core.annotation.Order;
import org.springframework.stereotype.Component;
import org.springframework.web.filter.OncePerRequestFilter;

import java.io.IOException;
import java.util.Optional;

/**
 * The machine (BYOA) branch of the auth chain — the Dioschub assistant acting as
 * the human. Runs BEFORE {@link DeviceFilter}. When a request carries a valid
 * {@code X-Meridian-Grant} (the scoped delegation token — see {@link AssistantGrant}):
 *
 * <ol>
 *   <li>resolve the human's sandbox from the grant's {@code dev} claim (NOT a
 *       cookie — the adapter never holds the cookie);</li>
 *   <li>mark the request as acting AS {@code sub}, {@code isAgent=true}, carrying
 *       the granted {@code scope};</li>
 *   <li>stash the workspace so {@link DeviceFilter} skips its cookie/mint path.</li>
 * </ol>
 *
 * An invalid, expired, or unknown-device grant sets nothing — the request falls
 * through to {@link DeviceFilter} (no cookie → not signed in) and
 * {@link com.meridian.hr.web.AuthInterceptor} redirects it to {@code /login},
 * which the adapter's engine reads as the {@code 401 unauthorized} re-auth signal.
 * So a bad grant degrades to the exact same auth-failure path as a bad session —
 * no new failure mode.
 */
@Component
@Order(0)
public class MachineAuthFilter extends OncePerRequestFilter {

    public static final String HEADER = "X-Meridian-Grant";
    /** Request attributes the machine branch sets; read by {@link SessionContext}. */
    public static final String ATTR_MACHINE_USER = "meridian.machine.userId";
    public static final String ATTR_MACHINE_SCOPE = "meridian.machine.scope";

    private final AssistantGrant grants;
    private final WorkspaceStore store;

    public MachineAuthFilter(AssistantGrant grants, WorkspaceStore store) {
        this.grants = grants;
        this.store = store;
    }

    @Override
    protected void doFilterInternal(HttpServletRequest request, HttpServletResponse response, FilterChain chain)
            throws ServletException, IOException {

        String token = request.getHeader(HEADER);
        if (token != null && !token.isBlank()) {
            Optional<AssistantGrant.Claims> claims = grants.verify(token);
            if (claims.isPresent()) {
                Workspace ws = store.peek(claims.get().deviceId()); // the human's sandbox
                // Only honour the grant if the sandbox still exists AND the granted
                // user is real in it — else fall through to the /login path.
                if (ws != null && ws.employee(claims.get().userId()) != null) {
                    request.setAttribute(DeviceFilter.ATTR_DEVICE_ID, claims.get().deviceId());
                    request.setAttribute(DeviceFilter.ATTR_WORKSPACE, ws);
                    request.setAttribute(ATTR_MACHINE_USER, claims.get().userId());
                    request.setAttribute(ATTR_MACHINE_SCOPE, claims.get().scope());
                }
            }
        }

        chain.doFilter(request, response);
    }
}
