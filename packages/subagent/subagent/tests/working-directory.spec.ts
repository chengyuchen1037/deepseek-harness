import { startTestActivation } from './local-activation.ts'
import { mountWorkingDirectoryFixture } from './working-directory-fixture.ts'
import { mkdtemp, mkdir, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import { mountAgentLoopTestDependencies } from '@deepseek-ai/dsh-agent-loop-testkit'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import type { SessionId } from '@deepseek-ai/dsh-session'
import * as JsonlSessionPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import * as Spawn from '@deepseek-ai/dsh-subagent-spawn-in-process'
import * as Fork from '@deepseek-ai/dsh-subagent-fork-in-process'
import { MockAdapter, textResponse } from '../../../core/agent-loop/tests/mock-adapter.ts'
import SubagentRuntime from '../src/index.ts'
import { TestSessionQuery } from './test-session-query.ts'
import { brandString } from '@deepseek-ai/dsh-brand'

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'dsh-child-directory-'))
  const origin = join(root, 'origin')
  const first = join(origin, 'first')
  const second = join(origin, 'second')
  await mkdir(first, { recursive: true })
  await mkdir(second)
  const ctx = new Context()
  onTestFinished(async () => {
    await ctx.fiber.dispose()
    await rm(root, { recursive: true, force: true })
  })
  await mountAgentLoopTestDependencies(ctx, { workingDirectory: true })
  await ctx.plugin(AgentLoop, { agents: [] })
  await ctx.plugin(JsonlSessionPersistence, { root: join(root, 'sessions') })
  await ctx.plugin(TestSessionQuery)
  await mountWorkingDirectoryFixture(ctx)
  await ctx.plugin(SubagentRuntime)
  await ctx.plugin(Spawn, { providerName: 'spawn' })
  await ctx.plugin(Fork, { providerName: 'fork' })
  const adapter = new MockAdapter([textResponse('parent'), textResponse('child'), textResponse('continued')])
  ctx.llm.registerAdapter(['mock'], adapter)
  const { agent: parent } = await ctx.agents.create({
    sessionId: brandString<SessionId>('directory-parent'),
    meta: { cwd: origin },
    agentOptions: { provider: 'mock', model: 'mock' },
  })
  return { ctx, parent, origin, first, second, adapter }
}

describe('subagent working directories', () => {
  it.each(['spawn', 'fork'])('%s inherits current directory independently of origin and inherited history', async (provider) => {
    const { ctx, parent, origin, first, second } = await fixture()
    await ctx.workingDirectory.set(parent, first)
    parent.followup(createUserMessage({ content: [{ type: 'text', text: 'record first directory' }], source: { kind: 'user' } }))
    await parent.whenIdle()
    const selected = await ctx.workingDirectory.set(parent, second)
    const run = await startTestActivation(ctx, provider, {
      parent, prompt: [{ type: 'text', text: 'child' }], signal: new AbortController().signal,
    })
    await run.result
    const child = run.localAgent
    expect(child.session.header.cwd).toBe(origin)
    expect(ctx.workingDirectory.get(child.session)).toBe(selected)
    await ctx.workingDirectory.set(parent, first)
    expect(ctx.workingDirectory.get(child.session)).toBe(selected)
    await run.dispose()
  })

  it.each(['relative', 'absolute'])('retains an explicit %s directory when a continuable child cold-resumes', async (form) => {
    const { ctx, parent, origin, first, second } = await fixture()
    const selected = await realpath(second)
    const started = await ctx.subagents.startActivation({
      delivery: 'caller',
      provider: 'spawn', label: 'directory child',
      parent, cwd: form === 'absolute' ? second : 'second', prompt: [{ type: 'text', text: 'child' }],
      signal: new AbortController().signal,
    })
    await vi.waitFor(() => { expect(ctx.agents.get(started.childId)).toBeUndefined() })
    await ctx.workingDirectory.set(parent, first)
    await ctx.subagents.sendMessage(parent, started.childId, [{ type: 'text', text: 'continue' }], {
      signal: new AbortController().signal,
    })
    await vi.waitFor(() => { expect(ctx.agents.get(started.childId)).toBeUndefined() })
    using observed = await ctx.sessionQuery.observeSession(started.childId)
    expect(observed.header.cwd).toBe(origin)
    const last = observed.events.findLast(event => event.type === 'workspace-root/change')
    expect(last?.data).toMatchObject({ cwd: selected })
  })

  it('rolls back a local child whose setup realm has no directory service', async () => {
    const { ctx, parent, second, adapter } = await fixture()
    const beforeSessions = ctx.sessions.list().length
    const childId = brandString<SessionId>('missing-directory-service')
    const create = ctx.agents.create.bind(ctx.agents)
    const creation = vi.spyOn(ctx.agents, 'create').mockImplementation(options => create({
      ...options,
      setup: (childCtx, child) => options.setup?.(childCtx.isolate('workingDirectory'), child),
    }))
    try {
      await expect(ctx.subagents.startActivation({
        delivery: 'caller',
        provider: 'spawn', label: 'unavailable directory service', childId,
        parent, cwd: second, prompt: [{ type: 'text', text: 'child' }],
        signal: new AbortController().signal,
      })).rejects.toMatchObject({
        name: 'SubagentError',
        code: 'WORKING_DIRECTORY_UNAVAILABLE',
        message: expect.stringMatching(/subagents require the working-directory service/) as string,
      })

      expect(ctx.agents.list().map(agent => agent.id)).toEqual([parent.id])
      expect(parent.session.snapshotEvents().filter(event => event.type === 'subagent/catalog')).toEqual([])
      expect(ctx.sessions.list()).toHaveLength(beforeSessions)
      expect(adapter.requests).toEqual([])
    } finally {
      creation.mockRestore()
    }
  })

  it.each(['spawn', 'fork'] as const)(
    '%s inherits the parent tool environment captured at admission across local moves and cold resume',
    async (provider) => {
      const { ctx, parent, origin, first, second } = await fixture()
      const selected = await ctx.workingDirectory.set(parent, second)
      parent.session.append('workspace-root/change', {
        cwd: selected,
        environment: { id: 'build', cwd: '/srv/app' },
      })
      parent.followup(createUserMessage({ content: [{ type: 'text', text: 'record environment' }], source: { kind: 'user' } }))
      await parent.whenIdle()

      const entered = Promise.withResolvers<undefined>()
      const release = Promise.withResolvers<undefined>()
      const ensure = ctx.workingDirectory.ensure.bind(ctx.workingDirectory)
      const pause = vi.spyOn(ctx.workingDirectory, 'ensure').mockImplementationOnce(async (...args) => {
        entered.resolve(undefined)
        await release.promise
        return ensure(...args)
      })

      const starting = ctx.subagents.startActivation({
        delivery: 'caller',
        provider,
        label: 'environment child',
        parent,
        prompt: [{ type: 'text', text: 'child' }],
        signal: new AbortController().signal,
      })
      try {
        await entered.promise
        parent.session.append('workspace-root/change', {
          cwd: selected,
          environment: { id: 'later', cwd: '/srv/later' },
        })
        release.resolve(undefined)
      } finally {
        release.resolve(undefined)
        pause.mockRestore()
      }

      const started = await starting
      await started.result
      await vi.waitFor(() => { expect(ctx.agents.get(started.childId)).toBeUndefined() })

      await ctx.workingDirectory.set(parent, first)
      expect(ctx.workingDirectory.environment(parent.session)).toBeUndefined()

      await ctx.subagents.sendMessage(parent, started.childId, [{ type: 'text', text: 'continue' }], {
        signal: new AbortController().signal,
      })
      await vi.waitFor(() => { expect(ctx.agents.get(started.childId)).toBeUndefined() })

      using observed = await ctx.sessionQuery.observeSession(started.childId)
      expect(observed.header.cwd).toBe(origin)
      const changes = observed.events.filter(event => event.type === 'workspace-root/change')
      expect(changes.at(-1)?.data).toEqual({
        cwd: selected,
        environment: { id: 'build', cwd: '/srv/app' },
      })
      if (provider === 'fork') {
        // An unchanged fork seed already carries the selection, so creation appends no duplicate event.
        expect(changes.filter(event => event.data.environment !== undefined)).toHaveLength(1)
      }
    },
  )

  it.each([
    { label: 'a new directory on the same host', next: { id: 'build-a', cwd: '/srv/b' } },
    { label: 'another host', next: { id: 'build-b', cwd: '/srv/a' } },
    { label: 'the local environment', next: undefined },
  ] as const)('fork overrides a stale seed tool environment when the parent selects $label', async ({ next }) => {
    const { ctx, parent } = await fixture()
    const localCwd = await ctx.workingDirectory.ensure(parent)
    parent.session.append('workspace-root/change', {
      cwd: localCwd,
      environment: { id: 'build-a', cwd: '/srv/a' },
    })
    parent.followup(createUserMessage({ content: [{ type: 'text', text: 'seed turn' }], source: { kind: 'user' } }))
    await parent.whenIdle()

    parent.session.append('workspace-root/change', next === undefined
      ? { cwd: localCwd }
      : { cwd: localCwd, environment: next })

    const run = await startTestActivation(ctx, 'fork', {
      parent,
      prompt: [{ type: 'text', text: 'fork child' }],
      signal: new AbortController().signal,
    })
    await run.result
    expect(ctx.workingDirectory.get(run.localAgent.session)).toBe(localCwd)
    expect(ctx.workingDirectory.environment(run.localAgent.session)).toEqual(next)
    await run.dispose()
  })

  it('keeps the tool environment for a same-directory explicit cwd and selects the local environment when explicit cwd moves directories', async () => {
    const { ctx, parent, first, second } = await fixture()
    const selectedSecond = await ctx.workingDirectory.set(parent, second)
    parent.session.append('workspace-root/change', {
      cwd: selectedSecond,
      environment: { id: 'build', cwd: '/srv/app' },
    })
    parent.followup(createUserMessage({ content: [{ type: 'text', text: 'seed in second' }], source: { kind: 'user' } }))
    await parent.whenIdle()

    const sameDirRun = await startTestActivation(ctx, 'spawn', {
      parent,
      cwd: selectedSecond,
      prompt: [{ type: 'text', text: 'same directory child' }],
      signal: new AbortController().signal,
    })
    await sameDirRun.result
    expect(ctx.workingDirectory.get(sameDirRun.localAgent.session)).toBe(selectedSecond)
    expect(ctx.workingDirectory.environment(sameDirRun.localAgent.session)).toEqual({ id: 'build', cwd: '/srv/app' })
    await sameDirRun.dispose()

    const selectedFirst = await ctx.workingDirectory.set(parent, first)
    parent.session.append('workspace-root/change', {
      cwd: selectedFirst,
      environment: { id: 'build', cwd: '/srv/app' },
    })

    // Fork seed already sits in `selectedSecond` with `build` selected, so `workingDirectory.set`
    // is a no-op on the local path while the explicit move away from `selectedFirst` clears `environment`.
    const movedRun = await startTestActivation(ctx, 'fork', {
      parent,
      cwd: selectedSecond,
      prompt: [{ type: 'text', text: 'moved fork child' }],
      signal: new AbortController().signal,
    })
    await movedRun.result
    expect(ctx.workingDirectory.get(movedRun.localAgent.session)).toBe(selectedSecond)
    expect(ctx.workingDirectory.environment(movedRun.localAgent.session)).toBeUndefined()
    await movedRun.dispose()
  })
})
