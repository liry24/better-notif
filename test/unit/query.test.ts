import { expect, it } from 'vite-plus/test'

import { compareUtf8 } from '../../packages/better-notif/src/query'

const encoder = new TextEncoder()

function referenceCompareUtf8(a: string, b: string): number {
    const left = encoder.encode(a)
    const right = encoder.encode(b)
    const len = Math.min(left.length, right.length)
    for (let i = 0; i < len; i++) {
        if (left[i] !== right[i]) return left[i]! - right[i]!
    }
    return left.length - right.length
}

it('matches TextEncoder UTF-8 byte order across ASCII, BMP, high BMP, and astral strings', () => {
    const samples = [
        '',
        'a',
        'ab',
        'b',
        '10',
        '2',
        'user_1',
        'user_2',
        '\u007f',
        '\u0080',
        '\u07ff',
        '\u0800',
        'é',
        'α',
        '日本語',
        '一',
        '中',
        '\ud7ff',
        '\ue000',
        '\uffff',
        '😀',
        '\u{10000}',
        '\u{10ffff}',
        'a😀b',
        'a\ue000b',
        'a😀c',
        '\ud83d',
        '\ud83d\u0041',
        '\ud83d\u0042',
    ]
    for (const left of samples) {
        for (const right of samples) {
            expect(Math.sign(compareUtf8(left, right)), `${JSON.stringify(left)} vs ${JSON.stringify(right)}`).toBe(
                Math.sign(referenceCompareUtf8(left, right)),
            )
        }
    }
})
