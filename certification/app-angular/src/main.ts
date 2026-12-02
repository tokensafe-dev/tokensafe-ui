import { provideZonelessChangeDetection } from '@angular/core';
import { bootstrapApplication } from '@angular/platform-browser';
import { AppComponent } from './app.component';

// Explicit zoneless bootstrap (Angular 22): no zone.js polyfill is loaded, change
// detection is scheduled by the framework's own notifications.
bootstrapApplication(AppComponent, {
  providers: [provideZonelessChangeDetection()],
}).catch((err) => console.error(err));
