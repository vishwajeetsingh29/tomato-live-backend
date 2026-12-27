type OutboxNotifyHandler = (eventId: string) => Promise<void>;

let notifyHandler: OutboxNotifyHandler | null = null;

export function registerOutboxNotifier(handler: OutboxNotifyHandler): void {
  notifyHandler = handler;
}

export async function notifyOutboxCreated(eventId: string): Promise<void> {
  if (!notifyHandler) {
    return;
  }
  await notifyHandler(eventId).catch(() => undefined);
}
