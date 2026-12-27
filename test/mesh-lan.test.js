const test = require('node:test');
const assert = require('node:assert/strict');
const os = require('node:os');
const { isDirectLanPeer } = require('../lib/addr');
const { createBroker } = require('../lib/broker');

const interfaces = {
  'Wi-Fi': [{ family: 'IPv4', address: '192.168.7.94', netmask: '255.255.252.0', internal: false }],
  'ZeroTier': [{ family: 'IPv4', address: '10.223.163.29', netmask: '255.255.255.0', internal: false }],
};

test('token-free access is confined to an allowed receiving interface and its subnet', () => {
  assert.equal(isDirectLanPeer('192.168.7.93', '192.168.7.94', ['Wi-Fi'], interfaces), true);
  assert.equal(isDirectLanPeer('192.168.8.1', '192.168.7.94', ['Wi-Fi'], interfaces), false);
  assert.equal(isDirectLanPeer('10.223.163.110', '10.223.163.29', ['Wi-Fi'], interfaces), false);
  assert.equal(isDirectLanPeer('10.223.163.110', '10.223.163.29', ['Wi-Fi', 'ZeroTier'], interfaces), true);
});

test('mesh broker allows unsigned LAN registration only on an allowed interface', async () => {
  const original = os.networkInterfaces;
  os.networkInterfaces = () => ({ 'Wi-Fi': [{ family: 'IPv4', address: '127.0.0.1', netmask: '255.255.255.0', internal: false }] });
  const server = createBroker({ token: 'test-token', lanInterfaces: ['Wi-Fi'] });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${server.address().port}`;
  try {
    const registration = await fetch(`${url}/agent/register`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ id: 'test-agent' }) });
    assert.equal(registration.status, 200);
    const data = await registration.json();
    assert.ok(data.agentToken);
    os.networkInterfaces = () => ({ 'Other': [{ family: 'IPv4', address: '127.0.0.1', netmask: '255.255.255.0', internal: false }] });
    const blocked = await fetch(`${url}/agent/register`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
    assert.equal(blocked.status, 401);
    const { signedFetchJson } = require('../lib/transport');
    const authenticated = await signedFetchJson(`${url}/agent/register`, { method: 'POST', token: 'test-token', body: { id: 'remote-agent' } });
    assert.equal(authenticated.agentId, 'remote-agent');
  } finally {
    os.networkInterfaces = original;
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
});

test('mesh discovers an allowed LAN broker and registers an agent', async () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const { createMeshSupervisor } = require('../lib/mesh');
  const original = os.networkInterfaces;
  os.networkInterfaces = () => ({ 'Wi-Fi': [{ family: 'IPv4', address: '127.0.0.1', netmask: '255.255.255.0', internal: false }] });
  const remote = createBroker({ token: 'remote-secret', lanInterfaces: ['Wi-Fi'], nodeId: 'remote', nodeName: 'remote' });
  await new Promise((resolve) => remote.listen(0, '127.0.0.1', resolve));
  const remoteUrl = `http://127.0.0.1:${remote.address().port}`;
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lcr-mesh-test-'));
  const configPath = path.join(tmp, 'config.json');
  const probe = require('node:net').createServer();
  await new Promise((resolve) => probe.listen(0, '127.0.0.1', resolve));
  const localPort = probe.address().port;
  await new Promise((resolve) => probe.close(resolve));
  fs.writeFileSync(configPath, JSON.stringify({ node: { id: 'local', name: 'local' }, broker: { host: '127.0.0.1', port: localPort, token: 'secret' }, auth: { lanInterfaces: ['Wi-Fi'] }, discovery: { enabled: true, port: localPort }, peers: {} }));
  const supervisor = createMeshSupervisor({ configPath, log: () => {}, logError: () => {}, isLocalBrokerUrl: () => false, discover: async () => ({ nodes: [{ nodeId: 'remote', nodeName: 'remote', address: '127.0.0.1', brokerUrl: remoteUrl }] }) });
  try {
    supervisor.start();
    let agents = [];
    for (let i = 0; i < 40 && !agents.length; i++) {
      await new Promise((resolve) => setTimeout(resolve, 100));
      const response = await fetch(`${remoteUrl}/agents`);
      agents = (await response.json()).agents || [];
    }
    assert.equal(agents.length, 1);
    assert.equal(agents[0].id, 'local');
    const result = await fetch(`${remoteUrl}/agents/local/run`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ command: [process.execPath, '--version'], waitMs: 10000 }),
      signal: AbortSignal.timeout(12000),
    });
    const job = await result.json();
    assert.equal(result.status, 200);
    assert.equal(job.code, 0);
    assert.equal(job.stdout.trim(), process.version);
  } finally {
    await supervisor.stop();
    remote.closeAllConnections();
    await new Promise((resolve) => remote.close(resolve));
    os.networkInterfaces = original;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
