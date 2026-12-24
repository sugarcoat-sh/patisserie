import { expect, test } from 'vitest'

import { skillsAmong } from '@/lib/skill-upload'

/* Skills from a folder picked on this device */

const file = (path: string, content: string | number[] = 'x') => ({ path, bytes: typeof content === 'string' ? new TextEncoder().encode(content) : new Uint8Array(content) })

test('each folder with a SKILL.md is a skill, without what’s around it or clutter', () => {
  const skills = skillsAmong([
    file('repo/README.md'), file('repo/a/SKILL.md', 'A'), file('repo/a/run.sh', '#!/bin/sh'), file('repo/a/logo.png', [0x89, 0xff]), file('repo/a/.DS_Store'), file('repo/a/.git/config'),
    file('repo/a/inner/SKILL.md', 'B'), file('repo/ab/SKILL.md', 'C'),
  ])
  expect(skills).toEqual([
    [{ path: 'SKILL.md', content: 'A' }, { path: 'run.sh', content: '#!/bin/sh', executable: true }, { path: 'logo.png', content: 'if8=', base64: true }],
    [{ path: 'SKILL.md', content: 'B' }],
    [{ path: 'SKILL.md', content: 'C' }],
  ])
  expect(skillsAmong([file('repo/README.md')])).toEqual([])
})
