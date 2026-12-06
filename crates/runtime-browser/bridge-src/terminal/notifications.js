const notifications = new Map();
const listeners = new Set();
const keyFor = (workspaceId, target) =>
  JSON.stringify([workspaceId, target.type, target.session_id]);

export function notify(workspace, target, kind, title, message) {
  if (!workspace) return;
  const notification = {
    workspace_id: workspace.id,
    workspace_slug: workspace.slug,
    workspace_name: workspace.name,
    target,
    kind,
    title,
    message,
    created_at_ms: Date.now(),
  };
  const key = keyFor(workspace.id, target);
  notifications.delete(key);
  notifications.set(key, notification);
  while (notifications.size > 100) notifications.delete(notifications.keys().next().value);
  emit({ type: "upsert", notification });
}

function emit(message) {
  for (const listener of listeners) listener(message);
}

export function subscribeNotifications(listener) {
  listeners.add(listener);
  listener({ type: "hello", version: 1 });
  listener({ type: "snapshot", notifications: [...notifications.values()].reverse() });
  return () => listeners.delete(listener);
}

export function clearNotification(workspace_id, target) {
  if (notifications.delete(keyFor(workspace_id, target))) {
    emit({ type: "removed", workspace_id, target });
  }
}
