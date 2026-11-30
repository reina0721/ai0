import { useEffect, useState } from "react";
import { useConsole } from "../context/ConsoleContext.js";
import { CompactInput, RippleButton } from "../design-system/primitives/index.js";
import { WorkspaceRow, WorkspaceSection } from "./workspace-layout.js";

interface Job { jobId: string; name: string; status: string; activeElsewhere?: true; }
interface Page { chunks: { stream: string; text: string }[]; nextOffset: number; lossy: boolean; status: string; }

export function BackgroundJobsPanel() {
  const context = useConsole();
  const get = context?.ownerToken ? context.getAdmin : undefined;
  const instance = context?.snapshot?.instanceId;
  const [input, setInput] = useState("");
  const [session, setSession] = useState("");
  const [jobs, setJobs] = useState<Job[]>([]);
  const [selection, select] = useState<{ scopeKey: string; jobId: string }>();
  const scopeKey = JSON.stringify([instance, context?.mode, session]);
  const selected = selection?.scopeKey === scopeKey ? selection.jobId : "";
  const [output, setOutput] = useState("");
  const [error, setError] = useState("");
  useEffect(() => {
    setJobs([]); select(undefined); setOutput(""); setError("");
    if (!get || !session) return;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    async function refresh() {
      try {
        const value = await get!<{ jobs: Job[] }>("runtime/jobs?sessionId=" + encodeURIComponent(session), controller.signal);
        if (!controller.signal.aborted) { setJobs(value.jobs); setError(""); timer = setTimeout(refresh, 2000); }
      } catch (reason) { if (!controller.signal.aborted) setError(String(reason)); }
    }
    void refresh();
    return () => { controller.abort(); clearTimeout(timer); };
  }, [get, instance, session]);
  useEffect(() => {
    setOutput(""); setError("");
    if (!get || !session || !selected) return;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    let offset = 0;
    async function read() {
      try {
        const page = await get!<Page>("runtime/jobs?" + new URLSearchParams({ sessionId: session, jobId: selected, offset: String(offset) }), controller.signal);
        if (controller.signal.aborted) return;
        offset = page.nextOffset;
        setOutput(last => (last + (page.lossy ? "\n[较早的输出已过期]\n" : "") + page.chunks.map(x => x.text).join("")).slice(-262144));
        if (page.status === "running") timer = setTimeout(read, 750);
      } catch (reason) { if (!controller.signal.aborted) setError(String(reason)); }
    }
    void read();
    return () => { controller.abort(); clearTimeout(timer); };
  }, [get, instance, session, selected]);

  return <WorkspaceSection><h2>后台作业</h2><WorkspaceRow>
    <CompactInput ariaLabel="作业会话 ID" value={input} onInput={setInput} placeholder="会话 ID" />
    <RippleButton disabled={!get || !input.trim()} onClick={() => setSession(input.trim())}>查看作业</RippleButton>
  </WorkspaceRow>
    {error && <p role="alert">{error}</p>}
    {jobs.map(job => <div key={job.jobId}><RippleButton disabled={job.activeElsewhere} onClick={() => select({ scopeKey, jobId: job.jobId })}>
      {job.name} · {job.status}{job.activeElsewhere ? "（另一个宿主）" : ""}
    </RippleButton></div>)}
    {selected && <pre aria-label="作业输出">{output}</pre>}
  </WorkspaceSection>;
}
