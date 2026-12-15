/** Whether to steer long-context agents toward sequential cache reads and compression checkpoints.
 *
 * Opt-in only. Other NodeAgent workloads keep the upstream messages and read behavior. RULER
 * launchers set NODE_AGENT_RULER_GUIDED_READ=1 in the runtime environment.
 */
export const RULER_GUIDED_READ = process.env.NODE_AGENT_RULER_GUIDED_READ === '1';
