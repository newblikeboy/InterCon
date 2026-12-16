const { execFile } = require("node:child_process");
const { realpathSync } = require("node:fs");
const { createRequire } = require("node:module");
const path = require("node:path");
const { promisify } = require("node:util");

const execFileAsync = promisify(execFile);

function locateCli() {
  if (process.env.MESSAGE_AUTOSCALE_PM2_CLI) return realpathSync(process.env.MESSAGE_AUTOSCALE_PM2_CLI);
  for (const directory of (process.env.PATH || "").split(path.delimiter).filter(Boolean)) {
    try {
      const entry = realpathSync(path.join(directory, "pm2"));
      if (path.basename(path.dirname(entry)) === "bin") return entry;
    } catch { /* Try the next installation on PATH. */ }
  }
  return null;
}

function loadRpc(cli) {
  if (!cli) return null;
  const installed = createRequire(cli);
  try {
    const { DAEMON_RPC_PORT: endpoint } = installed("../paths.js")();
    let axon, rpc;
    try {
      axon = installed("../modules/pm2-axon");
      rpc = installed("../modules/pm2-axon-rpc");
    } catch {
      axon = installed("pm2-axon");
      rpc = installed("pm2-axon-rpc");
    }
    return () => new Promise((resolve, reject) => {
      const socket = axon.socket("req");
      const client = new rpc.Client(socket);
      let finished = false;
      const done = (error, rows) => {
        if (finished) return;
        finished = true;
        clearTimeout(timer);
        socket.close();
        if (error) reject(error);
        else resolve(rows);
      };
      const timer = setTimeout(() => done(new Error("PM2 status RPC timed out")), 3000);
      socket.on("error", done);
      socket.once("connect", () => client.call("getMonitorData", {}, done));
      try { socket.connect(endpoint); } catch (error) { done(error); }
    });
  } catch {
    return null;
  }
}

function createPm2Control() {
  const cli = locateCli();
  const rpcList = loadRpc(cli);
  const run = (args, timeout) => execFileAsync(cli ? process.execPath : "pm2", cli ? [cli, ...args] : args,
    { timeout, maxBuffer: 8 * 1024 * 1024, windowsHide: true });
  return {
    transport: rpcList ? "pm2_socket" : "pm2_cli",
    async list() {
      // The socket is closed after every snapshot. No daemon is launched by a status read.
      const rows = rpcList ? await rpcList() : JSON.parse((await run(["jlist"], 10000)).stdout);
      if (!Array.isArray(rows)) throw new Error("Invalid PM2 process list");
      return rows;
    },
    async operate(args, timeout) {
      await run(args, timeout);
    }
  };
}

module.exports = { createPm2Control };
