export const pushTag = 'taskcup-notifications';
export const pushSessionEnded = 'taskcup:push-session-ended';
export const pushBindingKey = 'taskcup.push-device';

export async function dismissPushNotifications(registration:ServiceWorkerRegistration) {
  for (const notification of await registration.getNotifications()) {
    if (notification.tag===pushTag || notification.tag.startsWith(pushTag+':')) notification.close();
  }
}
