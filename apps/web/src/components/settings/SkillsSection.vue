<!--
 The vault's skills (see Skill in @patisserie/core): folders of instructions agents read when a task
 calls for them. Written here, taken from a folder on this device, or from a git repository, which a
 connected server looks through. Each is saved on its own, as its files are records of their own.
-->
<template>
  <SettingsSection title="Skills" :icon="RiBookOpenLine">
    <p class="px-4 py-3 text-sm text-muted-foreground">
      Instructions, and the scripts and references that go with them, which agents read when a task calls for them. Threads get them from their next message,
      beside any in the project or on the machine. An agent does what a skill says, with everything the thread can reach: only add ones you trust.
    </p>
    <ul v-if="skills.length" class="divide-y">
      <li v-for="skill in skills" :key="skill.name" class="flex flex-col gap-2 px-4 py-3">
        <div class="flex items-start gap-2">
          <input
            type="checkbox"
            class="mt-0.5 size-4 shrink-0 accent-brand"
            :checked="!skill.disabled"
            :disabled="busy"
            :aria-label="`Use ${skill.name}`"
            title="Whether agents get it"
            @change="toggle(skill)"
          >
          <div class="min-w-0 flex-1">
            <p :class="cn('text-sm font-medium', skill.disabled && 'text-muted-foreground')">{{ skill.name }}</p>
            <p class="line-clamp-2 text-xs text-muted-foreground">{{ skill.description }}</p>
            <p v-if="aside(skill)" class="truncate pt-0.5 text-xs text-muted-foreground">{{ aside(skill) }}</p>
          </div>
          <Button v-if="skill.source" variant="ghost" size="sm" class="text-muted-foreground" :disabled="busy || !finder" title="Look in its repository for a newer version" @click="update(skill)">Update</Button>
          <Button variant="ghost" size="sm" class="text-muted-foreground" :disabled="busy || !filesOf(skill)" @click="edit(skill)">Edit</Button>
          <Button variant="ghost" size="sm" class="text-muted-foreground" :disabled="busy" @click="remove(skill)">{{ removing === skill.name ? 'Really remove?' : 'Remove' }}</Button>
        </div>
        <p v-if="!filesOf(skill)" class="text-xs text-status-attention">Its files haven’t come from the relays yet. Servers that have them already keep them.</p>
      </li>
    </ul>

    <!-- One being written or changed -->
    <div v-if="draft" class="flex flex-col gap-2 px-4 py-3">
      <textarea
        v-model="draft.main"
        :rows="Math.min(20, Math.max(8, draft.main.split('\n').length))"
        spellcheck="false"
        autocomplete="off"
        aria-label="SKILL.md"
        :class="area"
      />
      <ul v-if="draft.others.length" class="flex flex-col gap-1">
        <li v-for="(file, index) in draft.others" :key="file.path" class="flex items-center gap-2 text-xs">
          <span class="min-w-0 flex-1 truncate font-mono">{{ file.path }}</span>
          <span class="shrink-0 text-muted-foreground">{{ size(skillFileBytes(file)) }}</span>
          <Button variant="ghost" size="xs" class="text-muted-foreground" :aria-label="`Remove ${file.path}`" @click="draft.others.splice(index, 1)">Remove</Button>
        </li>
      </ul>
      <AudienceFields v-model:folders="draft.folders" v-model:harnesses="draft.harnesses" :choices="HARNESSES" />
      <div class="flex flex-wrap items-center gap-2">
        <Button size="sm" :disabled="busy || Boolean(draftProblem)" @click="saveDraft">{{ busy ? 'Saving…' : 'Save and push to servers' }}</Button>
        <Button variant="ghost" size="sm" :disabled="busy" @click="draft = null">Cancel</Button>
        <span v-if="draftProblem" class="text-sm text-destructive">{{ draftProblem }}</span>
      </div>
    </div>

    <!-- What a repository or a folder has, to pick from -->
    <form v-else-if="looking" class="flex flex-col gap-2 px-4 py-3" @submit.prevent="find">
      <div class="flex flex-col gap-2 sm:flex-row">
        <Input v-model="repo.address" class="font-mono text-sm sm:flex-1" placeholder="https://github.com/anthropics/skills" aria-label="Repository" spellcheck="false" />
        <Input v-model="repo.ref" class="font-mono text-sm sm:w-48" placeholder="Branch or tag" aria-label="Branch, tag or commit (the default branch when empty)" spellcheck="false" />
        <Button size="sm" type="submit" class="sm:h-9" :disabled="busy || !repo.address.trim() || !finder">{{ busy && !repo.found ? 'Looking…' : 'Find skills' }}</Button>
      </div>
      <p class="text-xs text-muted-foreground">
        <template v-if="finder">{{ finder.name }} looks through it, with the SSH keys in your secrets that are for every thread. What you add stays as it is until you update it.</template>
        <template v-else>Connect a server that’s up to date first: it’s what looks through the repository.</template>
      </p>
      <ul v-if="repo.found" class="flex max-h-96 flex-col gap-2 overflow-y-auto rounded-md border p-3">
        <li v-if="!repo.found.skills.length" class="text-sm text-muted-foreground">There are no skills in it (folders with a SKILL.md).</li>
        <li v-for="skill in repo.found.skills" :key="skill.path">
          <label class="flex items-start gap-2 text-sm">
            <input v-model="repo.picked" type="checkbox" class="mt-0.5 size-4 shrink-0 accent-brand" :value="skill.path" :disabled="Boolean(skill.problem)">
            <span class="min-w-0">
              <span class="font-medium">{{ skill.name }}</span>
              <span class="text-xs text-muted-foreground"> · {{ size(skill.bytes) }}{{ has(skill.name) ? ' · replaces yours' : '' }}</span>
              <span class="line-clamp-2 text-xs text-muted-foreground">{{ skill.problem ?? skill.description }}</span>
            </span>
          </label>
        </li>
      </ul>
      <div class="flex flex-wrap items-center gap-2">
        <Button v-if="repo.found?.skills.length" size="sm" type="button" :disabled="busy || !repo.picked.length" @click="addFound">{{ busy ? 'Adding…' : `Add ${repo.picked.length || ''}` }}</Button>
        <Button variant="ghost" size="sm" type="button" :disabled="busy" @click="looking = false">Cancel</Button>
      </div>
    </form>

    <div v-else class="flex flex-wrap items-center gap-2 px-4 py-3">
      <Button variant="outline" size="sm" :disabled="busy" @click="write"><RiAddLine />Write one</Button>
      <Button variant="outline" size="sm" :disabled="busy" @click="looking = true"><RiGitRepositoryLine />From a git repository</Button>
      <Button variant="outline" size="sm" :disabled="busy" @click="picker?.click()"><RiFolderUploadLine />From a folder</Button>
      <input ref="picker" type="file" webkitdirectory multiple class="hidden" aria-label="A folder with skills in it" @change="addFolder">
    </div>
    <p v-if="error || said" :class="cn('px-4 py-3 text-sm', error ? 'text-destructive' : 'text-muted-foreground')" role="status">{{ error || said }}</p>

    <ul v-if="servers.length" class="flex flex-col gap-1 px-4 py-3 text-sm">
      <li v-for="server in servers" :key="server.id" class="flex items-baseline gap-2">
        <span class="shrink-0 font-medium">{{ server.name }}</span>
        <span class="text-muted-foreground">{{ server.status }}</span>
      </li>
    </ul>
  </SettingsSection>
</template>

<script setup lang="ts">
import { computed, ref } from 'vue'
import { RiAddLine, RiBookOpenLine, RiFolderUploadLine, RiGitRepositoryLine } from '@remixicon/vue'
import { readSkill, skillFileBytes, type FoundSkill, type HarnessId, type SkillFile, type SkillSource, type StoredSkill } from '@patisserie/core'

import { useAppService } from '@/services/app'
import { HARNESS_NAMES } from '@/services/composer'
import { BLANK_SKILL, readPicked, skillsAmong } from '@/lib/skill-upload'
import { cn } from '@/lib/utils'
import { fromAudience, toAudience, type Audience } from './audience'

import AudienceFields from '@/components/settings/AudienceFields.vue'
import SettingsSection from '@/components/settings/SettingsSection.vue'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'

const app = useAppService()
const { vault } = app
const { skills } = vault

const HARNESSES = Object.keys(HARNESS_NAMES) as HarnessId[]
const area = 'placeholder:text-muted-foreground dark:bg-input/30 border-input focus-visible:border-ring focus-visible:ring-ring/50 w-full min-w-0 resize-y rounded-md border bg-transparent px-3 py-2 font-mono text-xs shadow-xs outline-none focus-visible:ring-[3px]'
const size = (bytes: number) => (bytes < 1024 ? `${bytes} B` : bytes < 1024 * 1024 ? `${Math.round(bytes / 1024)} KB` : `${(bytes / 1024 / 1024).toFixed(1)} MB`)

const has = (name: string) => skills.value.some((skill) => skill.name === name)
const filesOf = (skill: StoredSkill) => vault.skillFiles.files.value.get(skill.hash)
/** Who it's for and where it came from, when there's something to say */
const aside = (skill: StoredSkill) => [
  skill.source && `${skill.source.repo.replace(/^https?:\/\/(.*@)?/, '')} at ${skill.source.commit.slice(0, 7)}`,
  skill.harnesses?.map((harness) => HARNESS_NAMES[harness]).join(', '),
  skill.folders?.join(', '),
].filter(Boolean).join(' · ')

const busy = ref(false)
const error = ref('')
const said = ref('')
/** One thing at a time, saying how it went */
const run = async (work: () => Promise<string | void>) => {
  busy.value = true
  error.value = ''
  said.value = ''
  try {
    said.value = (await work()) ?? ''
  } catch (e) {
    error.value = e instanceof Error ? e.message : 'That didn’t work.'
  } finally {
    busy.value = false
  }
}

const audience = ({ folders, harnesses, disabled }: Pick<StoredSkill, 'folders' | 'harnesses' | 'disabled'>) =>
  ({ ...(folders ? { folders } : {}), ...(harnesses ? { harnesses } : {}), ...(disabled ? { disabled } : {}) })

const toggle = (skill: StoredSkill) => run(() => vault.updateSkill(skill.name, audience({ ...skill, disabled: !skill.disabled })))

const removing = ref('')
const remove = (skill: StoredSkill) => {
  if (removing.value !== skill.name) {
    removing.value = skill.name
    return
  }
  removing.value = ''
  void run(() => vault.removeSkill(skill.name))
}

type Draft = Audience & { main: string; others: SkillFile[]; replaces?: string; disabled?: boolean; source?: SkillSource; before?: string }
const draft = ref<Draft | null>(null)
const begin = () => {
  error.value = ''
  said.value = ''
  removing.value = ''
  looking.value = false
}
const write = () => {
  begin()
  draft.value = { main: BLANK_SKILL, others: [], folders: '', harnesses: [] }
}
const edit = (skill: StoredSkill) => {
  const files = filesOf(skill)
  if (!files) return
  begin()
  const main = files.find((file) => file.path === 'SKILL.md')?.content ?? ''
  draft.value = { main, before: main, others: files.filter((file) => file.path !== 'SKILL.md'), replaces: skill.name, disabled: skill.disabled, source: skill.source, ...toAudience(skill) }
}
const draftFiles = ({ main, others }: Draft): SkillFile[] => [{ path: 'SKILL.md', content: main }, ...others]
const draftProblem = computed(() => {
  if (!draft.value) return ''
  const read = readSkill(draftFiles(draft.value))
  if ('problem' in read) return read.problem
  return read.name !== draft.value.replaces && has(read.name) ? `There’s already a skill named ${read.name}` : ''
})
const saveDraft = () => run(async () => {
  const saved = draft.value
  if (!saved) return
  await vault.saveSkill(draftFiles(saved), { ...fromAudience(saved), ...(saved.disabled ? { disabled: true } : {}), ...(saved.source ? { source: saved.source } : {}) }, saved.replaces)
  draft.value = null
})

/** Save a skill from elsewhere, in place of the one of its name if there is one, for whoever had that */
const put = async (files: SkillFile[], source?: SkillSource) => {
  const read = readSkill(files)
  if ('problem' in read) throw new Error(read.problem)
  const before = skills.value.find((skill) => skill.name === read.name)
  await vault.saveSkill(files, { ...(before ? audience(before) : {}), ...(source ? { source } : {}) }, before?.name)
  return read.name
}

const picker = ref<HTMLInputElement>()
const addFolder = (event: Event) => run(async () => {
  const input = event.target as HTMLInputElement
  const picked = input.files ? await readPicked(input.files) : []
  // The same folder can be picked again
  input.value = ''
  if (!picked.length) return
  const found = skillsAmong(picked)
  if (!found.length) throw new Error('There’s no skill in that folder: a skill is a folder with a SKILL.md')
  const names: string[] = []
  for (const files of found) names.push(await put(files))
  return `Added ${names.join(', ')}`
})

/** The server that looks through repositories */
const finder = computed(() => app.servers.workspaces.value.find((server) => server.state === 'connected' && server.info?.capabilities.includes('skills')))
const call = async () => {
  if (!finder.value) throw new Error('No connected server can look through repositories')
  return app.connections.rpc(finder.value.id)
}

type Found = { address: string; ref: string; commit: string; skills: FoundSkill[] }
/** Adding from a repository: which, what's in it, and what's picked of that */
const looking = ref(false)
const repo = ref<{ address: string; ref: string; found: Found | null; picked: string[] }>({ address: '', ref: '', found: null, picked: [] })
const find = () => run(async () => {
  const asked = repo.value
  const [address, ref] = [asked.address.trim(), asked.ref.trim()]
  asked.found = null
  asked.picked = []
  asked.found = { address, ref, ...await (await call()).call('skills.find', { repo: address, ...(ref ? { ref } : {}) }) }
})
const addFound = () => run(async () => {
  const { found, picked } = repo.value
  if (!found) return
  const names: string[] = []
  for (const path of picked) names.push(await fetchSkill({ repo: found.address, ...(found.ref ? { ref: found.ref } : {}), path, commit: found.commit }))
  looking.value = false
  repo.value = { address: '', ref: '', found: null, picked: [] }
  return `Added ${names.join(', ')}`
})
const fetchSkill = async (source: SkillSource): Promise<string> => {
  const { files } = await (await call()).call('skills.read', { repo: source.repo, commit: source.commit, path: source.path })
  return put(files, source)
}

const update = (skill: StoredSkill) => run(async () => {
  const { source } = skill
  if (!source) return
  const { commit, skills: there } = await (await call()).call('skills.find', { repo: source.repo, ...(source.ref ? { ref: source.ref } : {}) })
  const found = there.find((other) => other.path === source.path)
  if (!found) throw new Error(`${skill.name} isn’t in ${source.repo} any more`)
  if (found.name !== skill.name) throw new Error(`It’s named ${found.name} there now: add it from the repository`)
  const { hash } = skill
  await fetchSkill({ ...source, commit })
  return skills.value.find((other) => other.name === skill.name)?.hash === hash ? `${skill.name} is up to date` : `Updated ${skill.name}`
})

const servers = computed(() => app.servers.workspaces.value.map((server) => {
  const { info } = server
  const status = !info ? 'not connected: it gets them when it next connects'
    : info.capabilities.includes('skills') ? 'gives them, and MCP servers, to its threads'
    : 'needs an update to take skills and MCP servers'
  return { id: server.id, name: server.name, status }
}))
</script>
