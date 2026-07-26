package com.meridian.hr.session;

import com.meridian.hr.domain.Employee;
import com.meridian.hr.workspace.Workspace;
import jakarta.servlet.http.HttpServletRequest;
import org.springframework.stereotype.Component;
import org.springframework.web.context.annotation.RequestScope;

/**
 * Per-request view of who's calling and what they can see: the resolved workspace,
 * the signed-in user, and the derived {@link Actor}. Controllers inject this instead
 * of poking at request attributes. Populated by {@link DeviceFilter}.
 */
@Component
@RequestScope
public class SessionContext {

    private final HttpServletRequest request;

    public SessionContext(HttpServletRequest request) {
        this.request = request;
    }

    public String deviceId() {
        return (String) request.getAttribute(DeviceFilter.ATTR_DEVICE_ID);
    }

    public Workspace workspace() {
        return (Workspace) request.getAttribute(DeviceFilter.ATTR_WORKSPACE);
    }

    public Employee currentUser() {
        Workspace ws = workspace();
        if (ws == null) return null;
        // Machine (assistant) path: the grant names the acting user; the human's
        // sandbox was resolved from the grant's device by MachineAuthFilter.
        String machineUser = machineUserId();
        return machineUser != null ? ws.employee(machineUser) : ws.signedInUser();
    }

    public boolean isSignedIn() {
        return currentUser() != null;
    }

    /** True when this request is the assistant acting via a grant (not a human). */
    public boolean isMachine() {
        return machineUserId() != null;
    }

    /** The scope granted to the assistant for this request (space-delimited), or null for humans. */
    public String machineScope() {
        return (String) request.getAttribute(MachineAuthFilter.ATTR_MACHINE_SCOPE);
    }

    /**
     * The acting identity for this request. For the assistant (grant) path the
     * identity + role are still the human's — only {@code isAgent} flips true, so
     * every action is attributed to the assistant acting AS the user (audit seam).
     */
    public Actor actor() {
        Employee u = currentUser();
        if (u == null) return null;
        return new Actor(u.id, u.accessRole, isMachine());
    }

    private String machineUserId() {
        return (String) request.getAttribute(MachineAuthFilter.ATTR_MACHINE_USER);
    }
}
