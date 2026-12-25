self.addEventListener('push', (event) =>
  event.waitUntil(
    self.registration.showNotification('Guestfrom', { body: event.data?.text(), icon: '/mark.svg' }),
  ),
)
self.addEventListener('notificationclick', (event) => {
  event.notification.close()
  event.waitUntil(self.clients.openWindow('/'))
})
