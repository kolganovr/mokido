const { execFile } = require("child_process");

// Who holds the bridge port when it is not this process: another Mokido server
// (then this one proxies to it) or a program that has nothing to do with it.
// 8765 is not ours alone (AnkiConnect listens there by default), and
// "open the plugin and retry" never helps against a stranger.

const run = (file, args) => new Promise((resolve) => {
  execFile(file, args, { encoding: "utf8", timeout: 4000, windowsHide: true }, (err, stdout) => resolve(stdout || ""));
});

// A listening row is told by its foreign address (0.0.0.0:0, [::]:0): the state
// word is translated on some Windows versions.
function parseNetstat(text, port) {
  for (const line of String(text).split(/\r?\n/)) {
    const cols = line.trim().split(/\s+/);
    if (cols.length >= 4 && /^TCP$/i.test(cols[0]) && cols[1].endsWith(":" + port) && /:0$/.test(cols[2])) {
      return Number(cols[cols.length - 1]) || null;
    }
  }
  return null;
}

// { pid, name } of the listener, or null when the system does not tell.
async function portOwner(port) {
  if (process.platform === "win32") {
    const pid = parseNetstat(await run("netstat", ["-ano", "-p", "TCP"]), port);
    if (!pid) return null;
    const row = /^"([^"]+)"/m.exec(await run("tasklist", ["/FI", "PID eq " + pid, "/FO", "CSV", "/NH"]));
    return { pid, name: row ? row[1] : "" };
  }
  const out = await run("lsof", ["-nP", "-iTCP:" + port, "-sTCP:LISTEN", "-Fpc"]);
  const pid = /^p(\d+)/m.exec(out);
  const name = /^c(.+)/m.exec(out);
  return pid ? { pid: Number(pid[1]), name: name ? name[1] : "" } : null;
}

// "none": nobody listens. "mokido": a Mokido server, whatever its version or token.
// "stranger": something answers, but not as Mokido. "silent": it takes the
// connection and never answers, which a hung Mokido server also does.
async function probePort(port, token, timeoutMs = 2000) {
  for (let attempt = 0; ; attempt++) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/status`, {
        headers: token ? { "X-Bridge-Token": token } : {},
        redirect: "manual", // following it would carry the token to another host
        signal: AbortSignal.timeout(timeoutMs)
      });
      const text = await res.text();
      if (/bridge only accepts requests from/.test(text)) return "mokido";
      let body = null;
      try { body = JSON.parse(text); } catch (e) {}
      return body && (body.serverVersion || Array.isArray(body.targets)) ? "mokido" : "stranger";
    } catch (e) {
      if (e && e.cause && e.cause.code === "ECONNREFUSED") return "none";
      // A server that is just exiting drops the connection too: look once more.
      if (attempt > 0 || (e && e.name === "TimeoutError")) return "silent";
      await new Promise((r) => setTimeout(r, 200));
    }
  }
}

function describeOwner(port, who, owner) {
  const name = owner ? `${owner.name || "a process"} (PID ${owner.pid})` : "an unknown process";
  return who === "silent"
    ? `Port ${port} is held by ${name}, which does not answer: another program, or a Mokido server that hangs.`
    : `Port ${port} is held by another program, ${name}, not by Mokido.`;
}

// The error for the agent, or null when the port is free or Mokido has it.
// `answered`: the port has just replied to a call, so a probe that hangs now
// means a loaded machine, not a program that never answers.
async function portTakenError(port, token, answered = false) {
  const who = await probePort(port, token);
  if (who !== "stranger" && (who !== "silent" || answered)) return null;
  const err = new Error(describeOwner(port, who, await portOwner(port)) +
    " The Figma plugin cannot connect until the port is free. HINT: tell the user which program it is and ask them to close it" +
    " or change its port, then retry in 5 seconds: this server takes the port by itself. Reopening the plugin does not help. Do not stop the process without asking.");
  err.code = "PORT_TAKEN";
  return err;
}

module.exports = { portOwner, probePort, portTakenError, describeOwner, parseNetstat };
