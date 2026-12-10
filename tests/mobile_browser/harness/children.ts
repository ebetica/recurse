export async function liveChildren(): Promise<{ pid: number; argv: string }[]> {
  const ps = Bun.spawn(["ps", "-A", "-o", "pid=,ppid=,stat=,args="], {
    stdout: "pipe",
    stderr: "inherit",
  });
  const [output, code] = await Promise.all([
    new Response(ps.stdout).text(),
    ps.exited,
  ]);
  if (code !== 0) throw Error(`ps exited ${code} listing worker children`);
  const children: { pid: number; argv: string }[] = [];
  for (const line of output.split("\n")) {
    const match = /^\s*(\d+)\s+(\d+)\s+(\S+)\s+(.*)$/.exec(line);
    if (!match) continue;
    const [, pid, ppid, stat, args] = match;
    if (Number(ppid) !== process.pid || Number(pid) === ps.pid) continue;
    if (stat!.startsWith("Z")) continue;
    children.push({
      pid: Number(pid),
      argv: args!.replace(/(--token[ =])\S+/g, "$1…"),
    });
  }
  return children;
}
