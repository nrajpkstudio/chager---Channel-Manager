self.addEventListener('push', (event) =>
  event.waitUntil(
    self.registration.showNotification('Chager', { body: event.data?.text(), icon: '/mark.svg' }),
  ),
)
self.addEventListener('notificationclick', (event) => {
  event.notification.close()
  event.waitUntil(self.clients.openWindow('/'))
})
