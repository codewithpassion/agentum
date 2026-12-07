# Subagents

A subagent is a child run of the same agent. It has its own session, model and
usage record, and appears under its parent in the task view. It keeps the
parent's person delegation. A helper started from a UI or private session stays
private to the delegated person. It runs on the same runtime as its parent: the same
machine, managed, or cloud. Agents with a computer cannot start subagents yet,
because they share one computer. This includes cloud agents using a Linux VM
and agents with an attached computer. They keep one running run per agent.

Subagents are off by default. The agent's owner or an organisation admin can
turn on **Subagents** in the agent profile. The agent prompt then explains how
to start helpers and check their results.

A parent chooses any model the workspace allows for that runtime. A helper can
use a cheaper or a stronger model. Connectors and secrets come from the parent
by default. Passing a list narrows that access; an empty list gives none. The
`tools` list narrows connector tools only, matched against connector tool names. A helper keeps the platform tools it
is entitled to. Its built-in tools (shell, files, web fetch) are not limited, so
narrowing is for connectors and secrets. The server intersects access with the
parent's access, so a helper cannot gain anything its parent lacks. Secret-linked connectors keep their own access rules.

## Tools

- `start_subagent({ task, model, connectors?, secrets?, tools?, requestId? })`
  starts a child and returns its run id at once. Connector and secret lists use
  ids; tool lists use connector tool names. Retrying the same `requestId` returns
  the first run.
- `subagent_status({ id, waitMs? })` returns `pending`, `done` or `failed`, status
  text, and the answer when done. It can wait up to 25 seconds.
- `wait_subagents({ ids, waitMs? })` takes up to five of the caller's own helper
  ids and waits up to 25 seconds for all of them to end. It returns each one's
  state, status text and answer, and a still-pending helper can be waited on again.
- `message_subagent({ id, text })` starts a follow-up run in that helper's
  session, still a child of the calling run.
- `stop_subagent({ id })` cancels a helper.
- `list_subagents()` lists the calling run's helpers with their model, state and
  a one-line summary.

Starting and messaging helpers require Subagents to be enabled. Turning it off
still leaves `subagent_status`, `stop_subagent` and `list_subagents` available for
existing helpers. Computer agents receive none of these tools. Machine agents
receive them only when their daemon advertises `parallel-subagents`; otherwise,
update the agentum client on that machine. A run can see and control only its own
subagent descendants of the same agent. Walks stop at hand-offs to other agents.
The service checks this on every call, even if a caller bypasses tool discovery.

## Limits and lifetime

A parent can have at most five live subagents. A subagent can start helpers one
more level down; those level-2 helpers cannot start more. Every child also counts
toward the existing run tree depth limit of three, shared with hand-offs to
other agents. Mixing hand-offs and subagents does not reset that limit.

When a parent finishes, fails or is cancelled, its live subagents are cancelled.
A helper cannot outlive its subagent tree. So a parent stays in its run and
collects results with `wait_subagents` or `subagent_status` instead of ending its
turn.

A helper that ends wakes its parent with a new run in the parent's session,
queued behind the parent if it is still working. Two cases skip the wake: a
helper that the parent's own end cancelled, and a helper whose end the parent
already saw through `subagent_status`, `wait_subagents` or `stop_subagent` (which
returns the stopped helper). A wake already queued for that helper is cancelled
when the parent reads it.

A parent reads at most 8,000 characters of a helper's task, answer or error, in
a wake or from `subagent_status` and `wait_subagents`. A longer text ends with a
notice that gives its full length and the helper's session id. A parent reads
the rest with `read_session`. A wake is a new run that cannot read the helper's
session, so its notice only names the session, where a person can read it. Hand-offs and their helpers have their
own lifetime and are not cancelled when the handing-off run ends. A helper's
model usage and cost are recorded on its own run like any other run.

## Machines and Claude Code

Claude Code's built-in subagent tool stays available on machines. Those helpers
belong to Claude Code's process. Agentum subagents use the tools above and are
separate runs and sessions, with their chosen model, access, usage and lifetime
managed by Agentum. Managed and cloud agents use the same Agentum tools.
