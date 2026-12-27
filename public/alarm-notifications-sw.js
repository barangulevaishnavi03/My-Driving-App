// Notification-display worker only: no GPS collection, push subscription,
// network caching, trip data storage or interception of API requests.
"use strict";
self.addEventListener("install",event=>event.waitUntil(self.skipWaiting()));
self.addEventListener("activate",event=>event.waitUntil(self.clients.claim()));
self.addEventListener("notificationclick",event=>{
  event.notification.close();
  event.waitUntil((async()=>{
    const pages=await self.clients.matchAll({type:"window",includeUncontrolled:true});
    for(const page of pages){
      if(new URL(page.url).origin===self.location.origin&&"focus" in page){await page.focus();return;}
    }
    if(self.clients.openWindow)await self.clients.openWindow("/");
  })());
});
