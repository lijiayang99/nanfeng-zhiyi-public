// No chat cache, request interception or data payload.
self.addEventListener('push', event => {
  event.waitUntil(self.registration.showNotification('南风知意', {
    body: '你有一条新消息', icon: '/icon-192.png?v=cats', tag: 'new-message',
  }));
});
self.addEventListener('notificationclick', event => {
  event.notification.close();
  event.waitUntil((async () => {
    const tabs = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    for (const tab of tabs) {
      const url = new URL(tab.url);
      if (tab.frameType !== 'top-level' || url.origin !== self.location.origin || url.pathname !== '/') continue;
      try {
        await tab.focus();
        tab.postMessage('nf:open-chat');
        return;
      } catch { /* Window closed during activation, try the next one. */ }
    }
    return self.clients.openWindow('/');
  })());
});
