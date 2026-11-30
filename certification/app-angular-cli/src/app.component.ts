import { Component, type OnInit } from '@angular/core';

/**
 * Certification probe component.
 *
 * The button is the browser case target (`probe-btn`, action `click`); clicking
 * it changes the label, so `mutate.ephemeralDispatch` / `verify.surfaceDiff`
 * have a real DOM diff. `certificationProbe` is the store the store-action
 * verify case drives (`conformance-probe`), and one fetch gives L4 a trace.
 */
@Component({
  selector: 'app-root',
  standalone: true,
  template: `
    <h1>OUMV cert app (Angular)</h1>
    <button data-agent-id="probe-btn" (click)="onProbe()">clicks: {{ clicks }}</button>
  `,
})
export class AppComponent implements OnInit {
  clicks = 0;

  onProbe(): void {
    this.clicks += 1;
  }

  ngOnInit(): void {
    const bridge = (window as any).__OUMV_ANGULAR__;
    bridge?.registerStore(
      'certificationProbe',
      () => ({ clicks: this.clicks }),
      {
        'conformance-probe': () => {
          this.clicks += 1;
        },
      }
    );
    void fetch('/api/stats').catch(() => {});
  }
}
