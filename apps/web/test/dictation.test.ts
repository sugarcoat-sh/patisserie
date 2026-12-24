import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { DictatedText } from '../src/lib/dictation/draft'
import type { ListenEvents, SpeechEngine } from '../src/lib/dictation/engine'
import { features } from '../src/lib/dictation/features'
import { Recognizer, type Heard } from '../src/lib/dictation/recognizer'
import { Resampler } from '../src/lib/dictation/resample'
import { Segmenter } from '../src/lib/dictation/segments'
import { tidy } from '../src/lib/dictation/tidy'
import { Composer } from '../src/services/composer'
import { Dictation } from '../src/services/dictation'
import { MemoryDatabase } from './memory-storage'

const RATE = 16_000
/** Somebody speaking, as far as loudness goes: a tone, a syllable every quarter of a second, in a room that isn't quite silent */
const speech = (seconds: number, level = 0.2) => sound(seconds, (t) => Math.sin(2 * Math.PI * 220 * t) * level * (0.6 + 0.4 * Math.sin(2 * Math.PI * 4 * t)))
const silence = (seconds: number) => sound(seconds, () => 0)
let noise = 1
function sound(seconds: number, at: (t: number) => number): Float32Array {
  return Float32Array.from({ length: Math.round(seconds * RATE) }, (_, i) => {
    noise = (noise * 16807) % 2147483647
    return at(i / RATE) + (noise / 2147483647 - 0.5) * 0.002
  })
}
const join = (...parts: Float32Array[]) => Float32Array.from(parts.flatMap((part) => [...part]))
const length = (samples: Float32Array) => samples.length / RATE

describe('what the model hears', () => {
  it('is the same however loud it is', () => {
    const said = speech(1, 0.05)
    const [soft, loud] = [4, 32].map((louder) => features(said.map((value) => value * louder))) as [ReturnType<typeof features>, ReturnType<typeof features>]
    expect(soft.frames).toBe(101)
    // Where it's all noise floor the two differ a little: the log has a floor of its own
    const apart = soft.data.reduce((sum, value, i) => sum + Math.abs(value - loud.data[i]!), 0) / soft.data.length
    expect(apart).toBeLessThan(0.02)
  })

  it.each([48_000, 44_100, 16_000])('comes from a microphone at %i Hz as at the model’s rate, however it’s cut up', (rate) => {
    const tone = Float32Array.from({ length: rate }, (_, i) => Math.sin((2 * Math.PI * 440 * i) / rate))
    const resampler = new Resampler(rate)
    const out: number[] = []
    for (let i = 0; i < tone.length; i += 2048) out.push(...resampler.push(tone.slice(i, i + 2048)))
    expect(Math.abs(out.length - RATE)).toBeLessThan(20)
    expect(Math.max(...out.slice(100, -100).map((value, i) => Math.abs(value - Math.sin((2 * Math.PI * 440 * (i + 100)) / RATE))))).toBeLessThan(0.001)
  })

  it('leaves out what the model’s rate can’t hold, rather than let it fold back as something else', () => {
    const out = new Resampler(48_000).push(Float32Array.from({ length: 48_000 }, (_, i) => Math.sin((2 * Math.PI * 12_000 * i) / 48_000)))
    expect(Math.max(...out.slice(100, -100).map(Math.abs))).toBeLessThan(0.001)
  })
})

describe('splitting where the speaker pauses', () => {
  it('hears nothing in silence, or in a click', () => {
    const segmenter = new Segmenter()
    expect(segmenter.push(join(silence(3), speech(0.04), silence(3)))).toEqual([])
    expect(segmenter.open).toBeNull()
    expect(segmenter.cut()).toBeNull()
  })

  it('ends a segment at a pause, and keeps what came just before the first word', () => {
    const segmenter = new Segmenter()
    const ended = segmenter.push(join(silence(2), speech(5), silence(1), speech(2)))
    expect(ended).toHaveLength(1)
    expect(length(ended[0]!.samples)).toBeGreaterThan(5.9)
    expect(length(ended[0]!.samples)).toBeLessThan(6.5)
    expect(segmenter.open?.id).toBe(ended[0]!.id + 1)
  })

  it('doesn’t end a short one at a short pause, but does when the speaker has stopped', () => {
    const segmenter = new Segmenter()
    expect(segmenter.push(join(silence(1), speech(1.5), silence(1), speech(1)))).toHaveLength(0)
    expect(segmenter.push(silence(2))).toHaveLength(1)
    expect(segmenter.open).toBeNull()
  })

  it('cuts somebody who never pauses, losing nothing', () => {
    const segmenter = new Segmenter()
    const said = join(silence(0.4), speech(40))
    const ended = segmenter.push(said)
    expect(ended.length).toBeGreaterThanOrEqual(2)
    for (const { samples } of ended) expect(length(samples)).toBeLessThanOrEqual(15)
    const all = [...ended, segmenter.cut()!].reduce((sum, { samples }) => sum + length(samples), 0)
    expect(all).toBeGreaterThan(40)
    expect(all).toBeLessThanOrEqual(length(said))
  })

  it('tells speech from a noisy room', () => {
    const room = (seconds: number) => sound(seconds, (t) => 0.01 * Math.sin(2 * Math.PI * 3000 * t))
    const segmenter = new Segmenter()
    segmenter.push(room(12))
    const before = segmenter.open
    expect(before).toBeNull()
    expect(segmenter.push(join(speech(5), room(1)))).toHaveLength(1)
  })
})

describe('text while it’s still being said', () => {
  /** A model that says how many seconds it was given, and takes as long as it's told to */
  function recognizer({ takes = 0, ready }: { takes?: number; ready?: Promise<unknown> } = {}) {
    let clock = 0
    const heard: Heard[] = []
    const passes: number[] = []
    const errors: unknown[] = []
    const made = new Recognizer({
      ready,
      transcribe: async (samples) => {
        passes.push(length(samples))
        clock += takes
        return `${Math.floor(length(samples))}s`
      },
      onheard: (each) => heard.push(each), onerror: (error) => errors.push(error), breathe: async () => {}, now: () => clock,
    })
    /** Live, a twentieth of a second at a time */
    const say = async (samples: Float32Array) => {
      for (let i = 0; i < samples.length; i += 800) {
        made.push(samples.slice(i, i + 800))
        clock += 50
        await new Promise((resolve) => setImmediate(resolve))
      }
    }
    return { made, heard, passes, errors, say }
  }

  it('shows the words as they come, then for good', async () => {
    const { made, heard, say } = recognizer()
    await say(join(silence(0.5), speech(3)))
    expect(heard.length).toBeGreaterThan(3)
    expect(heard.every(({ final }) => !final)).toBe(true)
    await made.finish()
    expect(heard.at(-1)).toMatchObject({ id: 0, final: true })
  })

  it('has nothing left to do when stopped after a pause', async () => {
    const { made, heard, passes, say } = recognizer()
    await say(join(silence(0.5), speech(2), silence(1)))
    const before = passes.length
    await made.finish()
    expect(passes).toHaveLength(before)
    expect(heard.at(-1)).toMatchObject({ final: true })
  })

  it('takes all that was said before the model was ready, at once', async () => {
    let load!: () => void
    const { made, heard, passes } = recognizer({ ready: new Promise<void>((resolve) => (load = resolve)) })
    made.push(join(silence(0.5), speech(5), silence(1), speech(5), silence(1)))
    await new Promise((resolve) => setImmediate(resolve))
    expect(passes).toEqual([])
    load()
    await made.finish()
    expect(heard.filter(({ final }) => final).map(({ id }) => id)).toEqual([0, 1])
  })

  it('misses nothing that comes in while it’s finishing a pass', async () => {
    const { made, heard } = recognizer()
    // With no turn of the event loop between them
    for (let i = 0; i < 3; i++) made.push(join(silence(0.5), speech(5), silence(1)))
    await made.finish()
    expect(heard.filter(({ final }) => final)).toHaveLength(3)
  })

  it('rests as long as it works, on a slow device', async () => {
    const { passes, say } = recognizer({ takes: 1000 })
    await say(join(silence(0.5), speech(8)))
    expect(passes.length).toBeLessThanOrEqual(9)
    expect(passes.length).toBeGreaterThan(3)
  })

  it('says so when the model fails', async () => {
    const { made, errors } = recognizer({ ready: Promise.reject(new Error('no model')) })
    made.push(join(silence(0.5), speech(2)))
    await made.finish()
    expect(errors).toEqual([new Error('no model')])
  })
})

describe('ums and uhs', () => {
  it.each([
    ['Um, so fix the bug.', 'So fix the bug.'],
    ['Fix the, uh, login page.', 'Fix the, login page.'],
    ['Fix the uh login page.', 'Fix the login page.'],
    ['Fix the login page, um.', 'Fix the login page.'],
    ['Is it done? Uh, no.', 'Is it done? No.'],
    ['Um. Uh, hmm.', ''],
    ['Mm-hmm, the umbrella hums.', 'Mm-hmm, the umbrella hums.'],
    ['', ''],
  ])('%j becomes %j', (said, text) => expect(tidy(said)).toBe(text))
})

describe('what’s said, in a draft', () => {
  const said = (id: number, text: string, final = false) => ({ id, text, final })

  it('goes where the caret was, and changes as it’s heard better', () => {
    const text = new DictatedText('Please before Friday.', 6)
    expect(text.hear(said(0, 'fix a bug'))).toBe('Please fix a bug before Friday.')
    expect(text.hear(said(0, 'fix the bug', true))).toBe('Please fix the bug before Friday.')
    expect(text.hear(said(1, 'and the test'))).toBe('Please fix the bug and the test before Friday.')
    expect(text.caret).toBe('Please fix the bug and the test'.length)
  })

  it('takes the place of the selection, once there’s something', () => {
    const text = new DictatedText('Fix everything now', 4, 14)
    expect(text.hear(said(0, ''))).toBe('Fix everything now')
    expect(text.hear(said(0, 'this'))).toBe('Fix this now')
  })

  it('starts a new line without a space, and doesn’t put one before a comma', () => {
    expect(new DictatedText('One\n').hear(said(0, 'two'))).toBe('One\ntwo')
    expect(new DictatedText('One, please', 3).hear(said(0, 'more'))).toBe('One more, please')
  })

  it('goes on around what the user changes elsewhere', () => {
    const text = new DictatedText('fix. Thanks', 3)
    text.hear(said(0, 'the bug'))
    text.edited('Please fix the bug. Thanks')
    expect(text.hear(said(0, 'the big bug'))).toBe('Please fix the big bug. Thanks')
    text.edited('Please fix the big bug. Thanks!')
    expect(text.hear(said(1, 'today'))).toBe('Please fix the big bug today. Thanks!')
  })

  it('leaves what was said to the user once they change it, and goes on after it', () => {
    const text = new DictatedText('')
    text.hear(said(0, 'Fix the log in page'))
    text.edited('Fix the login page')
    // What they said as they changed it was still on its way
    expect(text.hear(said(0, 'Fix the log in page and the', true))).toBe('Fix the login page and the')
    expect(text.hear(said(1, 'menu'))).toBe('Fix the login page and the menu')
    // A later pass that hears a word less loses nothing
    expect(text.hear(said(1, 'menu'))).toBe('Fix the login page and the menu')
    // Changed again: nothing comes twice
    text.edited('Fix the login page and that menu')
    expect(text.hear(said(1, 'menu today', true))).toBe('Fix the login page and that menu today')
  })

  it.each([
    ['Open the log in page', 'Open the login page, and wait', 'and wait'],
    ['Fix the log in', 'Fix the login page', 'page'],
    ['Fix the login', 'Fix the log in page', 'page'],
    ['Look at what it', 'Look at what it’s doing', 'doing'],
    ['The end', 'The end', ''],
    ['Send them a mail', 'Send them', ''],
  ])('knows where “%s”, which the user changed, ends in “%s”', (had, now, rest) => {
    const text = new DictatedText('')
    text.hear(said(0, had))
    text.edited(had.toUpperCase())
    expect(text.hear(said(0, now, true))).toBe(had.toUpperCase() + (rest && ` ${rest}`))
  })

  it.each([
    ['in front, starting with nothing there', 'Thanks!', 0, 'Hi Claude. '],
    ['in front, with the letter it begins with', '', 0, 'WWW: '],
    ['behind something', 'So. Thanks!', 3, 'Hi '],
  ])('loses none of it to somebody typing %s as it comes', (_where, draft, caret, typed) => {
    const text = new DictatedText(draft, caret)
    const saying = 'Write a doc string for this function'.split(' ')
    let now = text.hear(said(0, saying[0]!))
    ;[...typed].forEach((letter, i) => {
      now = now.slice(0, i) + letter + now.slice(i)
      text.edited(now)
      now = text.hear(said(0, saying.slice(0, 2 + (i % 5)).join(' ')))
    })
    const [front, back] = [draft.slice(0, caret), draft.slice(caret)]
    expect(text.hear(said(0, saying.join(' '), true))).toBe(`${typed}${front}${front ? ' ' : ''}${saying.join(' ')}${back && !back.startsWith(' ') ? ' ' : ''}${back}`)
  })

  it('takes the place of the selection, and gives it back when it was no word after all', () => {
    const text = new DictatedText('Fix everything now', 4, 14)
    expect(text.hear(said(0, 'Uh-huh'))).toBe('Fix Uh-huh now')
    expect(text.hear(said(0, '', true))).toBe('Fix everything now')
    expect(text.hear(said(1, 'this'))).toBe('Fix this now')
    // The caret goes behind it. Were it left selected, the next key would replace it
    expect([4, 14].map((at) => text.follow(at))).toEqual([8, 8])
    expect(text.hear(said(1, 'this and that'))).toBe('Fix this and that now')
    expect([0, 4, 6, 8, 12].map((at) => text.follow(at))).toEqual([0, 4, 6, 17, 21])
  })

  it('leaves the caret with what the user types in front', () => {
    const text = new DictatedText('')
    text.hear(said(0, 'fix the bug'))
    text.edited('Please can you fix the bug')
    expect(text.hear(said(0, 'fix the bug now'))).toBe('Please can you fix the bug now')
    expect([15, 26].map((at) => text.follow(at))).toEqual([15, 30])
  })

  it('goes on after what they typed behind it', () => {
    const text = new DictatedText('')
    text.hear(said(0, 'Look at'))
    text.edited('Look at src/app.ts')
    expect(text.hear(said(1, 'and fix it'))).toBe('Look at src/app.ts and fix it')
    text.edited('')
    expect(text.hear(said(2, 'Never mind'))).toBe('Never mind')
  })
})

describe('dictating', () => {
  beforeEach(() => void vi.useFakeTimers())
  afterEach(() => void vi.useRealTimers())

  async function setup(changes: Partial<SpeechEngine> = {}) {
    let events!: ListenEvents
    const listening = { finish: vi.fn(async () => {}) }
    const engine = {
      supported: true, bytes: 100, kept: vi.fn(async () => true), download: vi.fn(async () => {}), load: vi.fn(async () => {}), unload: vi.fn(), forget: vi.fn(async () => {}),
      listen: vi.fn(async (given: ListenEvents) => {
        events = given
        return listening
      }),
      ...changes,
    }
    const composer = await Composer.from({ storage: new MemoryDatabase(), servers: {} as never, threads: {} as never })
    const dictation = new Dictation({ composer, engine })
    await vi.advanceTimersByTimeAsync(0)
    return { dictation, composer, engine, listening, say: (text: string, id = 0) => events.onheard({ id, text, final: false }), events: () => events }
  }

  it('types what’s said into the thread’s draft, until it’s stopped', async () => {
    const { dictation, composer, listening, engine, say } = await setup()
    composer.for('t1').draft = 'Hi.'
    await dictation.start('t1')
    expect(dictation.state.value).toBe('listening')
    expect([dictation.in('t1'), dictation.in('t2')]).toEqual([true, false])
    say('Fix it')
    expect(composer.for('t1').draft).toBe('Hi. Fix it')

    // The last of it comes after the microphone is off
    listening.finish.mockImplementation(async () => say('Fix it now.'))
    await dictation.finish()
    expect(composer.for('t1').draft).toBe('Hi. Fix it now.')
    expect(dictation.state.value).toBe('off')
    // The memory is given back, but not straight away
    expect(engine.unload).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(5 * 60_000)
    expect(engine.unload).toHaveBeenCalled()
  })

  it('leaves what the user changed as it is', async () => {
    const { dictation, composer, say } = await setup()
    await dictation.start('t1')
    say('Fix the log in')
    composer.for('t1').draft = 'Fix the login'
    // The rest of what they were saying goes behind it, and what they corrected stays corrected
    say('Fix the log in page')
    expect(composer.for('t1').draft).toBe('Fix the login page')
  })

  it('stops by itself when nobody speaks, or the microphone goes away', async () => {
    const { dictation, events, say } = await setup()
    await dictation.start('t1')
    await vi.advanceTimersByTimeAsync(50_000)
    say('Still here')
    await vi.advanceTimersByTimeAsync(50_000)
    expect(dictation.state.value).toBe('listening')
    await vi.advanceTimersByTimeAsync(11_000)
    expect(dictation.state.value).toBe('off')

    await dictation.start('t1')
    events().onend()
    await vi.advanceTimersByTimeAsync(0)
    expect(dictation.state.value).toBe('off')
  })

  it('says what’s wrong when the microphone is blocked, and can be tried again', async () => {
    const { dictation, engine } = await setup()
    engine.listen.mockRejectedValueOnce(Object.assign(new Error('Permission denied'), { name: 'NotAllowedError' }))
    await dictation.start('t1')
    expect(dictation.state.value).toBe('off')
    expect(dictation.error.value).toContain('the microphone is blocked')
    await dictation.start('t1')
    expect(dictation.state.value).toBe('listening')
    expect(dictation.error.value).toBe('')
  })

  it('stops when the model can’t be loaded, and closes the microphone', async () => {
    const { dictation, listening } = await setup({ load: vi.fn(async () => { throw new Error('offline') }) })
    await dictation.start('t1')
    await vi.advanceTimersByTimeAsync(0)
    expect(dictation.state.value).toBe('off')
    expect(dictation.error.value).toBe('Couldn’t listen: offline.')
    expect(listening.finish).toHaveBeenCalled()
  })

  it('closes the microphone when it’s no longer wanted by the time it opens', async () => {
    let open!: (listening: { finish: () => Promise<void> }) => void
    const { dictation, listening } = await setup({ listen: () => new Promise((resolve) => (open = resolve)) })
    const starting = dictation.start('t1')
    void dictation.finish()
    open(listening)
    await starting
    expect(listening.finish).toHaveBeenCalledOnce()
    expect(dictation.state.value).toBe('off')
  })

  it('says so when the model fails, and that the end is missing', async () => {
    const { dictation, composer, say, events } = await setup()
    await dictation.start('t1')
    say('Delete the old branch')
    const lost = new Error('std::bad_alloc')
    events().onfail(lost)
    expect(dictation.state.value).toBe('finishing')
    expect(await dictation.finish()).toBe(false)
    expect(dictation.state.value).toBe('off')
    expect(composer.for('t1').draft).toBe('Delete the old branch')
    // In the thread it's about, until it's been dealt with
    expect([dictation.errorIn('t1'), dictation.errorIn('t2')]).toEqual(['Couldn’t listen: this device ran out of memory for it.', ''])
    dictation.dismissError()
    expect(dictation.errorIn('t1')).toBe('')
    expect(await dictation.finish()).toBe(true)
  })

  it('doesn’t make the user wait for a last pass that takes forever', async () => {
    let fail!: (error: Error) => void
    const { dictation, listening } = await setup({ unload: () => fail(new Error('it was stopped')) })
    await dictation.start('t1')
    listening.finish.mockImplementation(() => new Promise<void>((_, reject) => (fail = reject)))
    const finishing = dictation.finish()
    // Tapping twice isn't giving up
    dictation.giveUp()
    await vi.advanceTimersByTimeAsync(1000)
    expect([dictation.state.value, dictation.slow.value]).toEqual(['finishing', false])
    await vi.advanceTimersByTimeAsync(1500)
    expect(dictation.slow.value).toBe(true)
    dictation.giveUp()
    expect(await finishing).toBe(false)
    expect([dictation.state.value, dictation.slow.value, dictation.error.value]).toEqual(['off', false, ''])
  })

  it('can be removed while it’s stuck on the last pass', async () => {
    let fail!: (error: Error) => void
    const { dictation, listening } = await setup({ forget: async () => fail(new Error('it was removed')) })
    await dictation.start('t1')
    listening.finish.mockImplementation(() => new Promise<void>((_, reject) => (fail = reject)))
    void dictation.finish()
    await dictation.remove()
    expect([dictation.state.value, dictation.downloaded.value, dictation.error.value]).toEqual(['off', false, ''])
  })

  it('asks again when the model is gone from this device, rather than download it unasked', async () => {
    const { dictation, engine } = await setup({ load: vi.fn(async () => { throw Object.assign(new Error('gone'), { name: 'ModelMissing' }) }) })
    await dictation.start('t1')
    await vi.advanceTimersByTimeAsync(0)
    expect([dictation.state.value, dictation.downloaded.value]).toEqual(['off', false])
    expect(dictation.errorIn('t1')).toContain('isn’t on this device any more')
    expect(engine.download).not.toHaveBeenCalled()
  })

  it('keeps out of the way while the user composes a character', async () => {
    const { dictation, composer, say } = await setup()
    await dictation.start('t1')
    say('Fix the bug')
    dictation.hold()
    say('Fix the bug on the')
    say('Fix the bug on the page')
    say('today', 1)
    expect(composer.for('t1').draft).toBe('Fix the bug')
    composer.for('t1').draft = 'Fix the bug日本'
    dictation.release()
    expect(composer.for('t1').draft).toBe('Fix the bug日本 on the page today')
    // Stopping doesn't wait for it
    dictation.hold()
    say('today please', 1)
    expect(await dictation.finish()).toBe(true)
    expect(composer.for('t1').draft).toBe('Fix the bug日本 on the page today please')
  })

  it('downloads the model once, and says how far it is', async () => {
    let done!: () => void
    const { dictation, engine } = await setup({ kept: async () => false, download: vi.fn((onprogress) => new Promise<void>((resolve) => { onprogress(0.4); done = resolve })) })
    expect(dictation.downloaded.value).toBe(false)
    const downloading = dictation.download()
    expect([dictation.state.value, dictation.progress.value]).toEqual(['downloading', 0.4])
    done()
    expect(await downloading).toBe(true)
    expect([dictation.state.value, dictation.downloaded.value]).toEqual(['off', true])
    await dictation.remove()
    expect(engine.forget).toHaveBeenCalled()
    expect(dictation.downloaded.value).toBe(false)
  })

  it('calling off the download isn’t an error, and a failed one is', async () => {
    let fail!: (error: Error) => void
    const { dictation } = await setup({ kept: async () => false, download: () => new Promise<void>((_, reject) => (fail = reject)), unload: () => fail(new Error('it was stopped')) })
    let downloading = dictation.download()
    dictation.cancelDownload()
    expect(await downloading).toBe(false)
    expect(dictation.error.value).toBe('')
    downloading = dictation.download()
    fail(new Error('the speech model’s site answered 503'))
    expect(await downloading).toBe(false)
    expect(dictation.error.value).toBe('Couldn’t get dictation ready: the speech model’s site answered 503.')
  })

  it('isn’t there without an engine, as on the landing page', async () => {
    const dictation = new Dictation({ composer: {} as never })
    expect(dictation.available).toBe(false)
    await dictation.start('t1')
    expect(dictation.state.value).toBe('off')
  })
})
