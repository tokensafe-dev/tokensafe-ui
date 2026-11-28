import { createSignal, onMount } from 'solid-js';

export function App() {
  const [probes, setProbes] = createSignal(0);

  onMount(() => {
    let done = false;
    const register = () => {
      if (done) return;
      if (window.__OUMV_SOLID__) {
        done = true;
        window.__OUMV_SOLID__.registerStore(
          'certificationProbe',
          () => ({ probes: probes() }),
          { 'conformance-probe': () => setProbes((value) => value + 1) }
        );
        // One real request produces a real L4 trace.
        fetch('/api/stats').catch(() => {});
        return;
      }
      setTimeout(register, 50);
    };
    register();
  });

  return (
    <main>
      <h1>OUMV Solid certification app</h1>
      <button data-agent-id="probe-btn" onClick={() => setProbes((value) => value + 1)}>
        Probe {probes()}
      </button>
    </main>
  );
}

export default App;
