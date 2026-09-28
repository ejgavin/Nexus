(() => {
  const form = document.querySelector('#test-form');
  const runButton = document.querySelector('#run');
  const hostInput = document.querySelector('#host');
  const portInput = document.querySelector('#port');
  const usernameInput = document.querySelector('#username');
  const passwordInput = document.querySelector('#password');
  const statusDot = document.querySelector('#status-dot');
  const statusTitle = document.querySelector('#status-title');
  const statusMessage = document.querySelector('#status-message');
  const details = document.querySelector('#details');
  const log = document.querySelector('#log');

  const setStatus = (kind, title, message) => {
    statusDot.className = `status-dot ${kind}`;
    statusTitle.textContent = title;
    statusMessage.textContent = message;
  };

  const showDetails = (items) => {
    details.replaceChildren();
    for (const [key, value] of items) {
      const dt = document.createElement('dt');
      const dd = document.createElement('dd');
      dt.textContent = key;
      dd.textContent = value;
      details.append(dt, dd);
    }
    details.hidden = items.length === 0;
  };

  const appendLog = (message) => {
    log.hidden = false;
    log.textContent += `${new Date().toLocaleTimeString()}  ${message}\n`;
  };

  const waitForGathering = (pc, timeoutMs) => new Promise((resolve) => {
    if (pc.iceGatheringState === 'complete') return resolve(true);
    let settled = false;
    const finish = (complete) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      pc.removeEventListener('icegatheringstatechange', onStateChange);
      resolve(complete);
    };
    const onStateChange = () => {
      if (pc.iceGatheringState === 'complete') finish(true);
    };
    const timeout = setTimeout(() => finish(false), timeoutMs);
    pc.addEventListener('icegatheringstatechange', onStateChange);
  });

  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (!window.isSecureContext || !window.RTCPeerConnection) {
      setStatus('fail', 'Secure browser context required', 'Open this page over HTTPS in a browser that supports WebRTC.');
      return;
    }

    const host = hostInput.value.trim();
    const port = Number(portInput.value);
    const username = usernameInput.value.trim();
    const password = passwordInput.value;
    if (!/^[a-z0-9.-]+$/i.test(host) || !Number.isInteger(port) || port < 1 || port > 65535 || !username || !password) {
      setStatus('fail', 'Check the inputs', 'Enter a hostname, valid port, username, and password.');
      return;
    }

    const turnUrl = `turns:${host}:${port}?transport=tcp`;
    let pc;
    runButton.disabled = true;
    details.hidden = true;
    log.textContent = '';
    setStatus('running', 'Requesting TURN allocation…', 'Relay-only ICE is enabled. Waiting for the TCP/TLS TURN response.');
    appendLog(`ICE policy: relay only; server: turns:${host}:${port}?transport=tcp`);

    try {
      pc = new RTCPeerConnection({
        iceServers: [{ urls: [turnUrl], username, credential: password }],
        iceTransportPolicy: 'relay',
        bundlePolicy: 'max-bundle',
        candidatePoolSize: 0,
      });
      const candidateEvents = [];
      const gatheringErrors = [];

      pc.onicecandidate = (event) => {
        if (!event.candidate) return;
        const line = event.candidate.candidate;
        const type = line.match(/\btyp\s+(host|srflx|prflx|relay)\b/i)?.[1]?.toLowerCase() || 'unknown';
        const protocol = event.candidate.protocol || line.split(/\s+/)[2] || 'unknown';
        candidateEvents.push({ type, protocol: String(protocol).toLowerCase() });
      };
      pc.onicecandidateerror = (event) => {
        const error = `TURN candidate error ${event.errorCode || 'unknown'}${event.errorText ? `: ${event.errorText}` : ''}`;
        gatheringErrors.push(error);
        appendLog(error);
      };

      // Creating an offer starts ICE gathering. No remote description is set,
      // so this page never connects to a peer or sends media/data through TURN.
      pc.createDataChannel('tcp-turn-probe');
      await pc.setLocalDescription(await pc.createOffer());
      const gatheringComplete = await waitForGathering(pc, 20000);
      const stats = await pc.getStats();
      const localCandidates = [...stats.values()].filter((stat) => stat.type === 'local-candidate');
      const relays = localCandidates.filter((stat) => stat.candidateType === 'relay');
      const relayTransports = [...new Set(relays.map((stat) => String(stat.relayProtocol || '').toLowerCase()).filter(Boolean))];
      const candidateProtocols = [...new Set(relays.map((stat) => String(stat.protocol || '').toLowerCase()).filter(Boolean))];
      const candidateTypes = [...new Set([
        ...localCandidates.map((stat) => stat.candidateType),
        ...candidateEvents.map((candidate) => candidate.type),
      ].filter(Boolean))];
      const tcpRelayConfirmed = relayTransports.some((protocol) => protocol === 'tcp' || protocol === 'tls');
      const unexpectedTypes = candidateTypes.filter((type) => type !== 'relay');

      if (relays.length && tcpRelayConfirmed) {
        setStatus('pass', 'TURN over TCP/TLS succeeded', 'The browser authenticated and obtained a relay candidate. No peer or media session was created.');
        appendLog(`PASS: browser-to-TURN transport reported ${relayTransports.join(', ').toUpperCase()}.`);
      } else if (relays.length) {
        setStatus('fail', 'Relay allocated, TCP/TLS not confirmed', 'A relay candidate was gathered, but this browser did not report a TCP/TLS TURN transport.');
        appendLog(`Relay candidate found; reported TURN transport: ${relayTransports.join(', ') || 'not exposed by browser'}.`);
      } else {
        setStatus('fail', 'TURN allocation failed', gatheringComplete ? 'No relay candidate was returned. Check the hostname, port, credentials, and firewall.' : 'No relay candidate arrived before the 20-second timeout. Check the hostname, port, credentials, and firewall.');
        appendLog(gatheringErrors[0] || 'No relay candidate was gathered.');
      }

      const detailItems = [
        ['TURN URL', `turns:${host}:${port}?transport=tcp`],
        ['ICE policy', 'relay only'],
        ['Relay candidates', String(relays.length)],
        ['Browser → TURN', relayTransports.map((protocol) => protocol.toUpperCase()).join(', ') || 'not reported'],
        ['Candidate protocol', candidateProtocols.join(', ').toUpperCase() || 'not reported'],
        ['Local candidate types', candidateTypes.join(', ') || 'none'],
        ['Gathering', gatheringComplete ? 'complete' : 'timed out'],
      ];
      if (unexpectedTypes.length) {
        detailItems.push(['Unexpected candidate types', unexpectedTypes.join(', ')]);
        appendLog(`Unexpected local candidate type reported: ${unexpectedTypes.join(', ')}. The test did not use a peer connection.`);
      }
      showDetails(detailItems);
    } catch (error) {
      setStatus('fail', 'Could not run the test', error instanceof Error ? error.message : 'The browser could not create a TURN test.');
      appendLog('Check that the page is open over HTTPS and that the browser supports WebRTC.');
    } finally {
      if (pc) pc.close();
      passwordInput.value = '';
      runButton.disabled = false;
    }
  });
})();
