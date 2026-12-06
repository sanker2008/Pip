// Give the gateway a test overlay while using real TCP connections on loopback.
import os from 'node:os';
import { Server } from 'node:net';
import { syncBuiltinESMExports } from 'node:module';

const interfaces = os.networkInterfaces;
os.networkInterfaces = () => ({ ...interfaces(), Tailscale: [
  { family: 'IPv4', address: '100.64.1.2', internal: false, netmask: '255.255.255.255' },
] });
syncBuiltinESMExports();
const tailLoopback = process.platform === 'darwin' ? '::1' : '127.0.0.2';
const listen = Server.prototype.listen;
Server.prototype.listen = function(options, ...args) {
  if (options?.host !== '100.64.1.2') return listen.call(this, options, ...args);
  this.prependListener('connection', socket => {
    Object.defineProperties(socket, {
      localAddress: { value: '100.64.1.2' }, remoteAddress: { value: '100.127.5.6' },
    });
  });
  const bound = this.address.bind(this);
  this.address = () => {
    const actual = bound();
    return actual && { ...actual, address: '100.64.1.2' };
  };
  return listen.call(this, { ...options, host: tailLoopback, ipv6Only: tailLoopback === '::1' }, ...args);
};
