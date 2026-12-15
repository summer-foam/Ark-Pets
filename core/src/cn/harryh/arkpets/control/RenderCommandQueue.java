/** Copyright (c) 2022-2026, Harry Huang
 * At GPL-3.0 License
 */
package cn.harryh.arkpets.control;

import java.util.concurrent.*;

/** Bounds render-thread work and cancels commands that have not executed before timeout. */
public final class RenderCommandQueue implements AutoCloseable {
    private final ArrayBlockingQueue<FutureTask<Object>> queue = new ArrayBlockingQueue<>(64);
    private volatile boolean closed;

    public Object call(Callable<Object> command, long timeoutMs) {
        return call(command, timeoutMs, Long.MAX_VALUE);
    }

    public Object call(Callable<Object> command, long timeoutMs, long requestDeadline) {
        long deadline = Math.min(requestDeadline, System.nanoTime() + TimeUnit.MILLISECONDS.toNanos(timeoutMs));
        if (System.nanoTime() >= deadline) throw busy();
        FutureTask<Object> task = new FutureTask<>(() -> {
            if (System.nanoTime() >= deadline) throw busy();
            return command.call();
        });
        if (closed || !queue.offer(task)) throw busy();
        if (closed) task.cancel(false);
        try {
            return task.get(Math.max(0, deadline - System.nanoTime()), TimeUnit.NANOSECONDS);
        } catch (TimeoutException | InterruptedException e) {
            if (e instanceof InterruptedException) Thread.currentThread().interrupt();
            synchronized (task) {
                if (!task.isDone()) task.cancel(false);
                else if (!task.isCancelled()) {
                    try { return task.get(); }
                    catch (InterruptedException interrupted) { Thread.currentThread().interrupt(); }
                    catch (ExecutionException failed) { throw unwrap(failed); }
                }
            }
            queue.remove(task);
            throw busy();
        } catch (ExecutionException e) {
            throw unwrap(e);
        } catch (CancellationException e) {
            throw busy();
        }
    }

    public void drain() {
        for (int i = 0; i < 64; i++) {
            FutureTask<Object> task = queue.poll();
            if (task == null) break;
            synchronized (task) { task.run(); }
        }
    }

    private RuntimeException unwrap(ExecutionException e) {
        return e.getCause() instanceof RuntimeException r ? r : new IllegalStateException(e.getCause());
    }

    private ExternalControl.Failure busy() {
        return new ExternalControl.Failure(503, "render_unavailable", "渲染线程繁忙或请求已超时");
    }

    @Override
    public void close() {
        closed = true;
        FutureTask<Object> task;
        while ((task = queue.poll()) != null) synchronized (task) { task.cancel(false); }
    }
}
