/** Copyright (c) 2022-2026, Harry Huang
 * At GPL-3.0 License
 */
package cn.harryh.arkpets.control;

import cn.harryh.arkpets.animations.AnimClip;
import cn.harryh.arkpets.animations.AnimData;

import java.util.*;
import java.util.function.LongSupplier;

/** Owns external actions exclusively on the render thread. */
public final class ExternalControl {
    public record Stage(int id, String name) {}

    public interface Target {
        int stage();
        Collection<Stage> stages();
        void changeStage(int id);
        String facing();
        void changeFacing(int sign);
        Collection<AnimClip> actions();
        AnimData idle();
        AnimData playing();
        boolean offer(AnimData action);
        void reset();
        boolean manual();
    }

    public static final class Failure extends RuntimeException {
        public final int status;
        public final String code;
        public Failure(int status, String code, String message) {
            super(message);
            this.status = status;
            this.code = code;
        }
    }

    static final long RECEIPT_TTL_MS = 60_000;
    static final int RECEIPT_CAPACITY = 4096;
    private record Request(String action, String mode, int leaseMs, String priority) {}
    private record Receipt(Request request, String leaseId, String originalOwner, long createdAt) {}
    private record EndedLease(String code, long endedAt) {}
    private final Target target;
    private final LongSupplier clock;
    private final Map<String, Receipt> receipts = new LinkedHashMap<>();
    private final Map<String, EndedLease> endedLeases = new LinkedHashMap<>();
    private final ControlDiscovery.Identity identity;
    private String leaseId, requestId, priority;
    private long deadline;
    private AnimData desired;
    private boolean started, completed, suspended;
    private int stage;

    public ExternalControl(Target target, ControlDiscovery.Identity identity) {
        this(target, identity, () -> System.nanoTime() / 1_000_000);
    }

    ExternalControl(Target target, ControlDiscovery.Identity identity, LongSupplier clock) {
        this.target = target;
        this.identity = identity;
        this.clock = clock;
        stage = target.stage();
    }

    ControlDiscovery.Identity identity() { return identity; }

    public boolean active() {
        maintain();
        return leaseId != null;
    }

    private void maintain() {
        if (leaseId != null && clock.getAsLong() >= deadline) endLease("lease_expired");
        else if (stage != target.stage() || target.manual()) release();
        stage = target.stage();
    }

    public void release() {
        if (desired != null && target.playing() == desired) {
            target.reset();
            target.offer(target.idle());
        }
        leaseId = requestId = priority = null;
        desired = null;
        started = completed = suspended = false;
    }

    public void tick(boolean physics) {
        tick(physics, false);
    }

    /** Applies a target only when physics and strict animation allow it. */
    public void tick(boolean physics, boolean idleWhileSuspended) {
        maintain();
        if (leaseId == null) return;
        if (physics) {
            if (!suspended) target.reset();
            suspended = true;
            if (idleWhileSuspended) target.offer(target.idle());
            return;
        }
        if (suspended) {
            if (!completed) started = false;
            suspended = false;
        }
        if (started && target.playing() != desired) completed = true;
        if (!started && !completed) {
            if (target.offer(desired) || desired.equals(target.playing())) {
                desired = target.playing();
                started = true;
            }
        } else if (completed) {
            target.offer(target.idle());
        }
    }

    public Map<String, Object> state() {
        maintain();
        Map<String, Object> result = new LinkedHashMap<>();
        result.put("instanceId", identity.instanceId());
        result.put("label", identity.label());
        result.put("model", identity.model());
        result.put("stage", target.stage());
        result.put("stageName", currentStage().name());
        result.put("facing", target.facing());
        result.put("manual", target.manual());
        result.put("currentAction", target.playing() == null ? null : target.playing().name());
        result.put("targetAction", desired == null ? null : desired.name());
        result.put("mode", target.manual() ? "manual" : leaseId == null ? "auto" : "external");
        result.put("priority", priority);
        result.put("leaseRemainingMs", remaining());
        result.put("requestId", requestId);
        result.put("status", status());
        return result;
    }

    private String status() {
        return desired == null || completed ? "idle" : started && !suspended && target.playing() == desired ? "applied" : "pending";
    }

    public Map<String, Object> actions() {
        maintain();
        return Map.of("actions", target.actions().stream().map(a -> Map.of(
                "id", a.fullName, "type", a.type.name().toLowerCase(Locale.ROOT), "modes", modes(a))).toList());
    }

    private List<String> modes(AnimClip clip) {
        boolean hold = clip.modifier == AnimClip.AnimModifier.LOOP ||
                (clip.modifier == AnimClip.AnimModifier.NONE && switch (clip.type) {
                    case IDLE, MOVE, SIT, SLEEP -> true;
                    default -> false;
                });
        return hold ? List.of("once", "hold") : List.of("once");
    }

    Map<String, Object> action(String id, String action, String mode, int leaseMs, String owner) {
        return action(id, action, mode, leaseMs, owner, "explicit");
    }

    public Map<String, Object> action(String id, String action, String mode, int leaseMs, String owner, String priority) {
        long now = beforeWrite();
        validateLease(leaseMs);
        if (id == null || id.isBlank() || id.length() > 128 || action == null || action.isBlank() || action.length() > 256)
            throw new Failure(400, "invalid_request", "动作参数无效");
        if (!("once".equals(mode) || "hold".equals(mode)))
            throw new Failure(400, "unsupported_mode", "不支持此动作模式");
        if (!("explicit".equals(priority) || "ambient".equals(priority)))
            throw new Failure(400, "invalid_priority", "priority 必须为 explicit 或 ambient");
        rejectEndedOwner(owner);
        Request request = new Request(action, mode, leaseMs, priority);
        Receipt previous = receipts.get(id);
        if (previous != null) {
            if (!previous.request.equals(request) ||
                    !(Objects.equals(owner, previous.leaseId) || Objects.equals(owner, previous.originalOwner)))
                throw requestConflict();
            if (!Objects.equals(previous.leaseId, leaseId)) {
                rejectEndedOwner(previous.leaseId);
                throw requestConflict();
            }
            return Map.of("leaseId", leaseId, "requestId", id, "status",
                    !id.equals(requestId) ? "superseded" : (completed || "applied".equals(status())) ? "applied" : "pending");
        }
        if (target.manual()) throw new Failure(409, "manual_mode", "手动模式正在控制动作");
        boolean preempt = leaseId != null && owner == null && "ambient".equals(this.priority) && "explicit".equals(priority);
        if (!preempt && (leaseId != null || owner != null)) {
            requireOwner(owner);
            if (!priority.equals(this.priority)) throw leaseFailure("lease_conflict");
        }
        AnimClip clip = target.actions().stream().filter(a -> a.fullName.equals(action)).findFirst()
                .orElseThrow(() -> new Failure(404, "unknown_action", "当前阶段不存在此动作"));
        if (!modes(clip).contains(mode)) throw new Failure(400, "unsupported_mode", "动作不支持此模式");
        if (receipts.size() >= RECEIPT_CAPACITY) throw new Failure(503, "request_capacity", "请求去重记录暂满");
        if (preempt) endLease("lease_preempted");
        if (desired != null && target.playing() == desired) target.reset();
        if (leaseId == null) leaseId = UUID.randomUUID().toString();
        this.priority = priority;
        requestId = id;
        deadline = now + leaseMs;
        desired = new AnimData(clip, "once".equals(mode) ? target.idle() : null, "hold".equals(mode), false);
        started = completed = suspended = false;
        receipts.put(id, new Receipt(request, leaseId, owner, now));
        return Map.of("leaseId", leaseId, "requestId", requestId, "status", "pending");
    }

    private Stage currentStage() {
        return target.stages().stream().filter(s -> s.id() == target.stage()).findFirst().orElseThrow();
    }

    public Map<String, Object> stages() {
        Stage current = currentStage();
        return Map.of("currentStage", current.id(), "currentStageName", current.name(), "stages", target.stages().stream()
                .sorted(Comparator.comparingInt(Stage::id))
                .map(s -> Map.of("id", s.id(), "name", s.name(), "current", s.equals(current))).toList());
    }

    public Map<String, Object> changeStage(Object stage, String owner) {
        beforeWrite();
        if (!(stage instanceof Integer) && !(stage instanceof String name && !name.isBlank() && name.length() <= 256))
            throw new Failure(400, "invalid_request", "stage 必须为整数或阶段名");
        Stage selected = target.stages().stream().filter(s -> stage.equals(s.id()) || stage.equals(s.name())).findFirst()
                .orElseThrow(() -> new Failure(404, "unknown_stage", "指定阶段不存在"));
        if (target.manual()) throw new Failure(409, "manual_mode", "手动模式正在控制动作");
        if (leaseId != null || owner != null) requireOwner(owner);
        release();
        if (selected.id() != target.stage()) target.changeStage(selected.id());
        Map<String, Object> result = new LinkedHashMap<>(stages());
        result.putAll(actions());
        return result;
    }

    public Map<String, Object> changeFacing(Object facing, String owner) {
        beforeWrite();
        if (!("left".equals(facing) || "right".equals(facing)))
            throw new Failure(400, "invalid_facing", "facing 必须为 left 或 right");
        if (leaseId != null || owner != null) requireOwner(owner);
        target.changeFacing("left".equals(facing) ? -1 : 1);
        return Map.of("facing", target.facing());
    }

    private long beforeWrite() {
        maintain();
        long now = clock.getAsLong();
        prune(receipts.values().iterator(), r -> now - r.createdAt() >= RECEIPT_TTL_MS);
        prune(endedLeases.values().iterator(), l -> now - l.endedAt() >= RECEIPT_TTL_MS);
        return now;
    }

    private static <T> void prune(Iterator<T> ordered, java.util.function.Predicate<T> expired) {
        while (ordered.hasNext() && expired.test(ordered.next())) ordered.remove();
    }

    private void endLease(String reason) {
        endedLeases.put(leaseId, new EndedLease(reason, clock.getAsLong()));
        release();
    }

    public Map<String, Object> renew(String owner, int leaseMs) {
        beforeWrite();
        validateLease(leaseMs);
        requireOwner(owner);
        deadline = clock.getAsLong() + leaseMs;
        return Map.of("leaseId", leaseId, "leaseRemainingMs", remaining());
    }

    public Map<String, Object> release(String owner) {
        beforeWrite();
        requireOwner(owner);
        release();
        return Map.of("released", true);
    }

    private long remaining() { return leaseId == null ? 0 : Math.max(0, deadline - clock.getAsLong()); }
    private void requireOwner(String owner) {
        rejectEndedOwner(owner);
        if (leaseId == null || !leaseId.equals(owner)) throw leaseFailure("lease_conflict");
    }

    private void rejectEndedOwner(String owner) {
        EndedLease ended = endedLeases.get(owner);
        if (ended != null) throw leaseFailure(ended.code());
    }

    private Failure requestConflict() {
        return new Failure(409, "request_conflict", "请求内容或租约归属不匹配");
    }

    private Failure leaseFailure(String code) {
        return new Failure(409, code, switch (code) {
            case "lease_expired" -> "租约已过期";
            case "lease_preempted" -> "租约已被抢占";
            default -> "租约归属不匹配";
        });
    }
    private void validateLease(int value) {
        if (value < 1000 || value > 30000) throw new Failure(400, "invalid_lease", "leaseMs 必须为 1000..30000");
    }
}
