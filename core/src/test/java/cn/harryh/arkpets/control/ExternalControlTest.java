/** Copyright (c) 2022-2026, Harry Huang
 * At GPL-3.0 License
 */
package cn.harryh.arkpets.control;

import cn.harryh.arkpets.animations.*;
import cn.harryh.arkpets.ArkConfig;
import com.badlogic.gdx.utils.Array;
import com.esotericsoftware.spine.*;
import org.junit.jupiter.api.Test;

import java.util.List;
import java.util.Map;
import java.util.concurrent.atomic.AtomicLong;

import static org.junit.jupiter.api.Assertions.*;

class ExternalControlTest {
    @Test void draggingWithoutDedicatedAnimationKeepsIdleAndResumesTarget() {
        Pet pet = new Pet();
        GeneralBehavior behavior = new GeneralBehavior(ArkConfig.getDefaultConfig(),
                new AnimClipGroup(pet.skeletonData.getAnimations()));
        ExternalControl control = new ExternalControl(pet, identity());
        control.action("drag", "Interact", "once", 30000, null);
        control.tick(false);
        assertNull(behavior.dragging(), "Ordinary dragging preserves the current animation");
        control.tick(true, true);
        assertNotNull(pet.playing());
        assertEquals("Idle", pet.playing().name());
        assertEquals("pending", control.state().get("status"));
        control.tick(false);
        assertEquals("Interact", pet.playing().name());
    }

    @Test void onceSitAndSleepSuccessorsUpdateActualWindowOffset() {
        for (String action : List.of("Sit", "Sleep")) {
            Pet pet = new Pet();
            pet.skeletonData.getAnimations().add(new Animation(action, new Array<>(), 1));
            AnimClip clip = new AnimClip(action, 1);
            pet.offer(new AnimData(clip, pet.idle(), false, false));
            assertEquals(action.equals("Sit") ? 100 : 50, pet.composer.getWindowOffsetY(2));
            pet.finish();
            assertEquals("Idle", pet.playing().name());
            assertEquals(10, pet.composer.getWindowOffsetY(2));
        }
    }

    @Test void staleCompletionCannotResetNewTrackWithSameName() {
        Pet pet = new Pet();
        pet.offer(new AnimData(pet.interact));
        AnimationState.TrackEntry stale = pet.animation.getCurrent(0);
        pet.animation.getData().setDefaultMix(2);
        AnimData replacement = new AnimData(pet.interact, pet.idle(), false, false);
        pet.offer(replacement);
        pet.composerListener.complete(stale);
        assertSame(replacement, pet.playing());
    }

    static ControlDiscovery.Identity identity() {
        return ControlDiscovery.Identity.create("测试桌宠", "C:\\private\\test-model", "ArkPets test", "3.13.1");
    }

    static class Pet implements ExternalControl.Target {
        final AnimClip idle = new AnimClip("Idle", 1), interact = new AnimClip("Interact", 1);
        final SkeletonData skeletonData = new SkeletonData();
        final AnimationState animation;
        final AnimComposer composer;
        AnimationState.AnimationStateListener composerListener;
        int applied, stage;
        boolean manual;
        Pet() {
            skeletonData.getAnimations().add(new Animation("Idle", new Array<>(), 1));
            skeletonData.getAnimations().add(new Animation("Interact", new Array<>(), 1));
            animation = new AnimationState(new AnimationStateData(skeletonData)) {
                @Override public void addListener(AnimationStateListener listener) {
                    composerListener = listener;
                    super.addListener(listener);
                }
            };
            composer = new AnimComposer(animation) {
                @Override protected void onApply(AnimData data) { applied++; }
            };
            offer(idle());
        }
        String facing = "right";
        public List<ExternalControl.Stage> stages() {
            return List.of(new ExternalControl.Stage(0, "C0"), new ExternalControl.Stage(1, "C1"));
        }
        public void changeStage(int id) { stage = id; }
        public String facing() { return facing; }
        public void changeFacing(int sign) { facing = sign < 0 ? "left" : "right"; }
        public int stage() { return stage; }
        public List<AnimClip> actions() { return List.of(idle, interact); }
        public AnimData idle() { return new AnimData(idle, null, true, false); }
        public AnimData playing() { return composer.getPlaying(); }
        public boolean offer(AnimData data) { return composer.offer(data); }
        public void reset() { composer.reset(); }
        public boolean manual() { return manual; }
        void finish() {
            animation.apply(new Skeleton(skeletonData));
            animation.update(1.1f);
            animation.apply(new Skeleton(skeletonData));
        }
    }

    @Test void onceCompletesWithoutReplayAndRetriesDoNotRenew() {
        Pet pet = new Pet();
        AtomicLong time = new AtomicLong();
        ExternalControl control = new ExternalControl(pet, identity(), time::get);
        Map<String, Object> receipt = control.action("r1", "Interact", "once", 1000, null);
        assertEquals("pending", control.state().get("status"));
        control.tick(false);
        assertEquals("applied", control.state().get("status"));
        int applied = pet.applied;
        control.action("r1", "Interact", "once", 1000, null);
        control.tick(false);
        assertEquals(applied, pet.applied);
        pet.finish();
        control.tick(false);
        assertEquals("Idle", control.state().get("currentAction"));
        assertEquals("idle", control.state().get("status"));
        applied = pet.applied;
        for (int i = 0; i < 20; i++) control.tick(false);
        assertEquals(applied, pet.applied);
        time.set(1000);
        assertFalse(control.active());
        assertThrows(ExternalControl.Failure.class, () -> control.renew((String) receipt.get("leaseId"), 1000));
        assertThrows(ExternalControl.Failure.class, () -> control.action("r1", "Interact", "once", 1000, null));
    }

    @Test void strictActionStaysPendingUntilActuallyApplied() {
        Pet pet = new Pet();
        pet.offer(new AnimData(pet.interact, pet.idle(), false, true));
        ExternalControl control = new ExternalControl(pet, identity());
        control.action("r", "Idle", "hold", 30000, null);
        control.tick(false);
        assertEquals("pending", control.state().get("status"));
        assertEquals("Interact", control.state().get("currentAction"));
        pet.finish();
        control.tick(false);
        assertEquals("applied", control.state().get("status"));
    }

    @Test void physicsResumesAndLocalChangesReleaseOwnership() {
        Pet pet = new Pet();
        ExternalControl control = new ExternalControl(pet, identity());
        control.action("r", "Interact", "once", 30000, null);
        control.tick(false);
        control.tick(true);
        pet.offer(pet.idle());
        assertEquals("pending", control.state().get("status"));
        control.tick(false);
        assertEquals("Interact", pet.playing().name());
        pet.stage++;
        assertFalse(control.active());
        control.action("r2", "Idle", "hold", 30000, null);
        pet.manual = true;
        assertFalse(control.active());
        assertThrows(ExternalControl.Failure.class, () -> control.action("r3", "Idle", "hold", 30000, null));
    }

    @Test void ownershipContentAndSupportedModesAreValidated() {
        ExternalControl control = new ExternalControl(new Pet(), identity());
        String lease = (String) control.action("r", "Idle", "hold", 1000, null).get("leaseId");
        assertThrows(ExternalControl.Failure.class, () -> control.action("other", "Idle", "hold", 1000, null));
        assertThrows(ExternalControl.Failure.class, () -> control.action("r", "Interact", "once", 1000, lease));
        assertThrows(ExternalControl.Failure.class, () -> control.action("r2", "Interact", "hold", 1000, lease));
        assertThrows(ExternalControl.Failure.class, () -> control.release("wrong"));
        assertEquals(true, control.release(lease).get("released"));
    }

    @Test void expiredReceiptsRestoreCapacityWithoutEvictingLiveReceipts() {
        AtomicLong time = new AtomicLong();
        ExternalControl control = new ExternalControl(new Pet(), identity(), time::get);
        String lease = (String) control.action("old", "Idle", "hold", 30000, null).get("leaseId");
        time.set(20000);
        for (int i = 1; i < ExternalControl.RECEIPT_CAPACITY; i++) {
            control.action("r" + i, "Idle", "hold", 30000, lease);
        }
        time.set(40000);
        control.renew(lease, 30000);
        assertEquals("request_capacity", assertThrows(ExternalControl.Failure.class,
                () -> control.action("new", "Idle", "hold", 30000, lease)).code);
        time.set(60000);
        assertEquals("pending", control.action("new", "Idle", "hold", 30000, lease).get("status"));
        assertEquals("superseded", control.action("r1", "Idle", "hold", 30000, lease).get("status"));
        assertEquals("request_conflict", assertThrows(ExternalControl.Failure.class,
                () -> control.action("r1", "Interact", "once", 30000, lease)).code);
        assertEquals("request_conflict", assertThrows(ExternalControl.Failure.class,
                () -> control.action("r1", "Idle", "hold", 30000, null)).code);
    }

    @Test void explicitPreemptsAmbientAndRetainsLeaseEndReasons() {
        AtomicLong time = new AtomicLong();
        ExternalControl control = new ExternalControl(new Pet(), identity(), time::get);
        String ambient = (String) control.action("ambient", "Idle", "hold", 1000, null, "ambient").get("leaseId");
        assertEquals("ambient", control.state().get("priority"));
        assertEquals("lease_conflict", assertThrows(ExternalControl.Failure.class,
                () -> control.action("ambient2", "Idle", "hold", 1000, null, "ambient")).code);
        assertEquals("unknown_action", assertThrows(ExternalControl.Failure.class,
                () -> control.action("invalid", "missing", "hold", 1000, null)).code);
        assertEquals("ambient", control.state().get("priority"));
        String explicit = (String) control.action("explicit", "Idle", "hold", 1000, null).get("leaseId");
        assertNotEquals(ambient, explicit);
        assertEquals("explicit", control.state().get("priority"));
        assertEquals("lease_preempted", assertThrows(ExternalControl.Failure.class, () -> control.renew(ambient, 1000)).code);
        assertEquals("lease_preempted", assertThrows(ExternalControl.Failure.class, () -> control.release(ambient)).code);
        assertEquals("lease_preempted", assertThrows(ExternalControl.Failure.class,
                () -> control.action("ambient", "Idle", "hold", 1000, ambient, "ambient")).code);
        assertEquals("lease_conflict", assertThrows(ExternalControl.Failure.class,
                () -> control.action("ambient3", "Idle", "hold", 1000, null, "ambient")).code);
        time.set(1000);
        assertEquals("lease_expired", assertThrows(ExternalControl.Failure.class, () -> control.release(explicit)).code);
        assertEquals("lease_conflict", assertThrows(ExternalControl.Failure.class, () -> control.release("foreign")).code);
        assertNull(control.state().get("priority"));
    }

    @Test void stageChangeRequiresTheActiveOwnerAndReportsEndedLeases() {
        AtomicLong time = new AtomicLong();
        ExternalControl control = new ExternalControl(new Pet(), identity(), time::get);
        String ambient = (String) control.action("ambient", "Idle", "hold", 1000, null, "ambient").get("leaseId");
        String explicit = (String) control.action("explicit", "Idle", "hold", 1000, null).get("leaseId");
        assertEquals("lease_preempted", assertThrows(ExternalControl.Failure.class,
                () -> control.changeStage("C1", ambient)).code);
        assertEquals("lease_conflict", assertThrows(ExternalControl.Failure.class,
                () -> control.changeStage("C1", null)).code);
        assertEquals(0, control.state().get("stage"));
        assertEquals(1, control.changeStage("C1", explicit).get("currentStage"));
        assertFalse(control.active());
        String expired = (String) control.action("expiry", "Idle", "hold", 1000, null).get("leaseId");
        time.set(1000);
        assertEquals("lease_expired", assertThrows(ExternalControl.Failure.class,
                () -> control.changeStage(0, expired)).code);
        assertEquals(0, control.changeStage(0, null).get("currentStage"));
    }

    @Test void firstRequestRetriesReportTerminationWithoutAnOwnerToken() {
        AtomicLong time = new AtomicLong();
        ExternalControl control = new ExternalControl(new Pet(), identity(), time::get);
        control.action("expired", "Idle", "hold", 1000, null);
        time.set(1000);
        assertEquals("lease_expired", assertThrows(ExternalControl.Failure.class,
                () -> control.action("expired", "Idle", "hold", 1000, null)).code);
        control.action("preempted", "Idle", "hold", 1000, null, "ambient");
        control.action("explicit", "Idle", "hold", 1000, null);
        assertEquals("lease_preempted", assertThrows(ExternalControl.Failure.class,
                () -> control.action("preempted", "Idle", "hold", 1000, null, "ambient")).code);
        assertEquals("request_conflict", assertThrows(ExternalControl.Failure.class,
                () -> control.action("preempted", "Idle", "once", 1000, null, "ambient")).code);
    }
}
