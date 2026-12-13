import { afterEach, describe, expect, it, vi } from "vitest"
import { createFakeSpotify } from "../test/fakeSpotify"
import {
  appendTracksToQueue,
  getConfirmedQueueOwnership,
  playSeedAndQueue,
  playTrack,
  QUEUE_TIMING,
  queuePrefixMatches,
  queueSnapshotMatchesRequested,
  replaceQueue,
  replaceUpcomingQueue,
  replaceUpcomingQueueForNewMix,
} from "./queueManager"

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

const stubNeverSettlingPlayer = () => {
  const never = () => new Promise<never>(() => undefined)
  vi.stubGlobal("Spicetify", {
    Player: { getShuffle: () => false },
    Platform: {
      PlayerAPI: {
        clearQueue: never,
        addToQueue: never,
        play: never,
      },
    },
  })
}

const expectTimedOut = async (promise: Promise<unknown>) => {
  const assertion = expect(promise).rejects.toMatchObject({
    name: "QueueOperationTimeoutError",
    code: "SERVICE_UNAVAILABLE",
  })
  await vi.advanceTimersByTimeAsync(5_001)
  await assertion
}

describe("queuePrefixMatches", () => {
  it("requires the full short queue or an eight-track quorum for a long queue", () => {
    expect(queuePrefixMatches(["a", "b", "c"], ["a", "b"])).toBe(false)
    expect(queuePrefixMatches(["a", "b", "c"], ["a", "b", "c"])).toBe(true)
    const expected = Array.from({ length: 50 }, (_, index) => `track-${index}`)
    expect(queuePrefixMatches(expected, expected.slice(0, 1))).toBe(false)
    expect(queuePrefixMatches(expected, expected.slice(0, 8))).toBe(true)
  })

  it("rejects stale or empty queue snapshots", () => {
    expect(queuePrefixMatches(["a", "b"], ["x", "b"])).toBe(false)
    expect(queuePrefixMatches(["a"], [])).toBe(false)
  })

  it("requires an empty actual queue when clearing", () => {
    expect(queuePrefixMatches([], [])).toBe(true)
    expect(queuePrefixMatches([], ["a"])).toBe(false)
  })

  it("rejects a stale tail after an otherwise valid requested prefix", () => {
    expect(
      queueSnapshotMatchesRequested(
        ["spotify:track:new-one", "spotify:track:new-two"],
        ["spotify:track:new-one", "spotify:track:new-two", "spotify:track:old"]
      )
    ).toBe(false)
    expect(
      queueSnapshotMatchesRequested(
        ["spotify:track:new-one", "spotify:track:new-two"],
        ["spotify:track:new-one", "spotify:track:new-two"]
      )
    ).toBe(true)
  })

  it("rejects reordered or duplicated entries beyond the hydration quorum", () => {
    const expected = Array.from({ length: 10 }, (_, index) => `spotify:track:${index}`)
    expect(queueSnapshotMatchesRequested(expected, [...expected.slice(0, 8), expected[9]])).toBe(
      false
    )
    expect(queueSnapshotMatchesRequested(expected, [...expected.slice(0, 8), expected[7]])).toBe(
      false
    )
    expect(queueSnapshotMatchesRequested(expected, expected.slice(0, 9))).toBe(true)
  })

  it("keeps all requested tracks owned after a partial hydration quorum", () => {
    const requestedUris = Array.from({ length: 50 }, (_, index) => `spotify:track:${index}`)
    expect(
      getConfirmedQueueOwnership({
        requestedUris,
        actualUris: requestedUris.slice(0, 8),
        verified: true,
      })
    ).toEqual(requestedUris)
  })

  it("times out a stuck queue clear", async () => {
    vi.useFakeTimers()
    stubNeverSettlingPlayer()
    await expectTimedOut(replaceQueue(["spotify:track:a"]))
  })

  it("times out a stuck queue add", async () => {
    vi.useFakeTimers()
    stubNeverSettlingPlayer()
    await expectTimedOut(appendTracksToQueue([{ uri: "spotify:track:a" }]))
  })

  it("times out stuck playback", async () => {
    vi.useFakeTimers()
    stubNeverSettlingPlayer()
    await expectTimedOut(playTrack("spotify:track:a"))
  })

  it("uses the public queue contract instead of fabricated private queue entries", async () => {
    const nextTracks: Array<{ uri: string }> = []
    const addToQueue = vi.fn(async (items: Array<{ uri: string }>) => {
      nextTracks.push(...items)
    })
    const setQueue = vi.fn(() => undefined)

    vi.stubGlobal("Spicetify", {
      Queue: { nextTracks, queueRevision: "revision-1" },
      Player: { getShuffle: () => false },
      Platform: {
        PlayerAPI: {
          clearQueue: vi.fn(async () => {
            nextTracks.splice(0)
          }),
          addToQueue,
          _queue: {
            _client: { setQueue },
            _queue: { prevTracks: [], queueRevision: "revision-1" },
          },
        },
      },
    })

    const commit = await replaceUpcomingQueue(null, ["spotify:track:one", "spotify:track:two"])

    expect(commit.verified).toBe(true)
    expect(addToQueue).toHaveBeenCalledWith([
      { uri: "spotify:track:one" },
      { uri: "spotify:track:two" },
    ])
    expect(setQueue).not.toHaveBeenCalled()
  })

  it("detaches the previous playback context before clearing and installing a new mix", async () => {
    const operations: string[] = []
    const nextTracks: Array<{ uri: string }> = [{ uri: "spotify:track:old" }]
    const playerData = {
      item: { uri: "spotify:track:current" },
      context: { uri: "spotify:playlist:previous" },
    }

    vi.stubGlobal("Spicetify", {
      Queue: { nextTracks },
      Player: { data: playerData, getShuffle: () => false },
      URI: {
        Type: {
          PLAYLIST: "playlist",
          PLAYLIST_V2: "playlist-v2",
          ALBUM: "album",
          ARTIST: "artist",
        },
        fromString: (uri: string) => ({ type: uri.split(":")[1] }),
      },
      Platform: {
        PlayerAPI: {
          getState: () => ({ sessionId: "session-1" }),
          updateContext: vi.fn(async (_sessionId: string, context: { uri: string }) => {
            operations.push("detach-context")
            playerData.context.uri = context.uri
          }),
          clearQueue: vi.fn(async () => {
            operations.push("clear-queue")
            nextTracks.splice(0)
          }),
          addToQueue: vi.fn(async (items: Array<{ uri: string }>) => {
            operations.push("add-new-mix")
            nextTracks.push(...items)
          }),
        },
      },
    })

    const commit = await replaceUpcomingQueueForNewMix(
      "spotify:track:current",
      ["spotify:track:new-one", "spotify:track:new-two"],
      "spotify:album:current"
    )

    expect(commit.verified).toBe(true)
    expect(operations).toEqual(["detach-context", "clear-queue", "add-new-mix"])
    expect(nextTracks).toEqual([{ uri: "spotify:track:new-one" }, { uri: "spotify:track:new-two" }])
  })

  it("retries a fresh takeover when an old track appears before the new mix completes", async () => {
    const nextTracks: Array<{ uri: string }> = [{ uri: "spotify:track:old" }]
    let installAttempt = 0
    const clearQueue = vi.fn(async () => nextTracks.splice(0))
    const addToQueue = vi.fn(async (items: Array<{ uri: string }>) => {
      installAttempt += 1
      if (installAttempt === 1) {
        nextTracks.push(items[0], { uri: "spotify:track:old" }, ...items.slice(1))
      } else {
        nextTracks.push(...items)
      }
    })

    vi.stubGlobal("Spicetify", {
      Queue: { nextTracks },
      Player: {
        data: { item: { uri: "spotify:track:current" }, context: { uri: "spotify:album:current" } },
        getShuffle: () => false,
      },
      URI: {
        Type: {
          PLAYLIST: "playlist",
          PLAYLIST_V2: "playlist-v2",
          ALBUM: "album",
          ARTIST: "artist",
        },
        fromString: (uri: string) => ({ type: uri.split(":")[1] }),
      },
      Platform: { PlayerAPI: { clearQueue, addToQueue } },
    })

    const commit = await replaceUpcomingQueueForNewMix(
      "spotify:track:current",
      ["spotify:track:new-one", "spotify:track:new-two"],
      "spotify:album:current"
    )

    expect(commit.verified).toBe(true)
    expect(clearQueue).toHaveBeenCalledTimes(2)
    expect(addToQueue).toHaveBeenCalledTimes(2)
    expect(nextTracks).toEqual([{ uri: "spotify:track:new-one" }, { uri: "spotify:track:new-two" }])
  })

  it("accepts Spotify context tracks appended after the complete new mix", async () => {
    const nextTracks: Array<{ uri: string }> = [
      { uri: "spotify:track:old" },
      { uri: "spotify:track:context-one" },
    ]
    const contextTail = [{ uri: "spotify:track:context-one" }, { uri: "spotify:track:context-two" }]
    const clearQueue = vi.fn(async () => nextTracks.splice(0))
    const addToQueue = vi.fn(async (items: Array<{ uri: string }>) => {
      nextTracks.push(...items, ...contextTail)
    })

    vi.stubGlobal("Spicetify", {
      Queue: { nextTracks },
      Player: {
        data: { item: { uri: "spotify:track:current" }, context: { uri: "spotify:album:current" } },
        getShuffle: () => false,
      },
      URI: {
        Type: {
          PLAYLIST: "playlist",
          PLAYLIST_V2: "playlist-v2",
          ALBUM: "album",
          ARTIST: "artist",
        },
        fromString: (uri: string) => ({ type: uri.split(":")[1] }),
      },
      Platform: { PlayerAPI: { clearQueue, addToQueue } },
    })

    const commit = await replaceUpcomingQueueForNewMix(
      "spotify:track:current",
      ["spotify:track:new-one", "spotify:track:new-two"],
      "spotify:album:current"
    )

    expect(commit.verified).toBe(true)
    expect(clearQueue).toHaveBeenCalledTimes(1)
    expect(nextTracks).toEqual([
      { uri: "spotify:track:new-one" },
      { uri: "spotify:track:new-two" },
      ...contextTail,
    ])
  })

  it("rejects a hydrated public prefix while the private queue interrupts the requested order", async () => {
    const nextTracks: Array<{ uri: string }> = [{ uri: "spotify:track:old" }]
    const privateTracks: Array<{ uri: string }> = [{ uri: "spotify:track:old" }]
    const requested = Array.from({ length: 10 }, (_, index) => ({
      uri: `spotify:track:new-${index}`,
    }))
    let installAttempt = 0
    const clearQueue = vi.fn(async () => {
      nextTracks.splice(0)
      privateTracks.splice(0)
    })
    const addToQueue = vi.fn(async (items: Array<{ uri: string }>) => {
      installAttempt += 1
      nextTracks.push(...items.slice(0, 8))
      privateTracks.push(...items)
      if (installAttempt === 1) {
        privateTracks.splice(8, 0, { uri: "spotify:track:old" })
      }
    })

    vi.stubGlobal("Spicetify", {
      Queue: { nextTracks },
      Player: {
        data: { item: { uri: "spotify:track:current" }, context: { uri: "spotify:album:current" } },
        getShuffle: () => false,
      },
      URI: {
        Type: {
          PLAYLIST: "playlist",
          PLAYLIST_V2: "playlist-v2",
          ALBUM: "album",
          ARTIST: "artist",
        },
        fromString: (uri: string) => ({ type: uri.split(":")[1] }),
      },
      Platform: {
        PlayerAPI: {
          clearQueue,
          addToQueue,
          _queue: { _queueState: { queued: privateTracks } },
        },
      },
    })

    const commit = await replaceUpcomingQueueForNewMix(
      "spotify:track:current",
      requested.map(({ uri }) => uri),
      "spotify:album:current"
    )

    expect(commit.verified).toBe(true)
    expect(clearQueue).toHaveBeenCalledTimes(2)
    expect(privateTracks).toEqual(requested)
  })

  it("accepts a stable public queue while an unrelated private snapshot is stale", async () => {
    const nextTracks: Array<{ uri: string }> = [{ uri: "spotify:track:old" }]
    const stalePrivateTracks: Array<{ uri: string }> = [{ uri: "spotify:track:old" }]
    const clearQueue = vi.fn(async () => nextTracks.splice(0))
    const addToQueue = vi.fn(async (items: Array<{ uri: string }>) => {
      nextTracks.push(...items)
    })

    vi.stubGlobal("Spicetify", {
      Queue: { nextTracks },
      Player: {
        data: { item: { uri: "spotify:track:current" }, context: { uri: "spotify:album:current" } },
        getShuffle: () => false,
      },
      URI: {
        Type: {
          PLAYLIST: "playlist",
          PLAYLIST_V2: "playlist-v2",
          ALBUM: "album",
          ARTIST: "artist",
        },
        fromString: (uri: string) => ({ type: uri.split(":")[1] }),
      },
      Platform: {
        PlayerAPI: {
          clearQueue,
          addToQueue,
          _queue: { _queueState: { queued: stalePrivateTracks } },
        },
      },
    })

    const commit = await replaceUpcomingQueueForNewMix(
      "spotify:track:current",
      ["spotify:track:new-one", "spotify:track:new-two"],
      "spotify:album:current"
    )

    expect(commit.verified).toBe(true)
    expect(clearQueue).toHaveBeenCalledTimes(1)
    expect(nextTracks).toEqual([{ uri: "spotify:track:new-one" }, { uri: "spotify:track:new-two" }])
  })

  it("restores the previous queue when a fresh install fails after clearing", async () => {
    const nextTracks: Array<{ uri: string }> = [{ uri: "spotify:track:old" }]
    const clearQueue = vi.fn(async () => nextTracks.splice(0))
    const addToQueue = vi.fn(async (items: Array<{ uri: string }>) => {
      if (items.some(({ uri }) => uri === "spotify:track:new")) throw new Error("install failed")
      nextTracks.push(...items)
    })

    vi.stubGlobal("Spicetify", {
      Queue: { nextTracks },
      Player: {
        data: { item: { uri: "spotify:track:current" }, context: { uri: "spotify:album:current" } },
        getShuffle: () => false,
      },
      URI: {
        Type: {
          PLAYLIST: "playlist",
          PLAYLIST_V2: "playlist-v2",
          ALBUM: "album",
          ARTIST: "artist",
        },
        fromString: (uri: string) => ({ type: uri.split(":")[1] }),
      },
      Platform: { PlayerAPI: { clearQueue, addToQueue } },
    })

    await expect(
      replaceUpcomingQueueForNewMix(
        "spotify:track:current",
        ["spotify:track:new"],
        "spotify:album:current"
      )
    ).rejects.toThrow("install failed")
    expect(nextTracks).toEqual([{ uri: "spotify:track:old" }])
    expect(clearQueue).toHaveBeenCalledTimes(2)
  })

  it("does not re-queue context tracks when rolling back a failed takeover", async () => {
    const nextTracks: Array<{ uri: string; provider: string }> = [
      { uri: "spotify:track:queued-old", provider: "queue" },
      { uri: "spotify:track:ctx-1", provider: "context" },
      { uri: "spotify:track:ctx-2", provider: "context" },
    ]
    const clearQueue = vi.fn(async () => {
      for (let i = nextTracks.length - 1; i >= 0; i -= 1) {
        if (nextTracks[i].provider === "queue") nextTracks.splice(i, 1)
      }
    })
    const addToQueue = vi.fn(async (items: Array<{ uri: string }>) => {
      if (items.some(({ uri }) => uri === "spotify:track:new")) throw new Error("install failed")
      nextTracks.unshift(...items.map((item) => ({ ...item, provider: "queue" })))
    })

    vi.stubGlobal("Spicetify", {
      Queue: { nextTracks },
      Player: {
        data: { item: { uri: "spotify:track:current" }, context: { uri: "spotify:album:current" } },
        getShuffle: () => false,
      },
      URI: {
        Type: {
          PLAYLIST: "playlist",
          PLAYLIST_V2: "playlist-v2",
          ALBUM: "album",
          ARTIST: "artist",
        },
        fromString: (uri: string) => ({ type: uri.split(":")[1] }),
      },
      Platform: { PlayerAPI: { clearQueue, addToQueue } },
    })

    await expect(
      replaceUpcomingQueueForNewMix(
        "spotify:track:current",
        ["spotify:track:new"],
        "spotify:album:current"
      )
    ).rejects.toThrow("install failed")

    expect(addToQueue).toHaveBeenLastCalledWith([{ uri: "spotify:track:queued-old" }])
  })

  it("playSeedAndQueue waits for playback to settle before queueing even when the seed is already playing", async () => {
    vi.useFakeTimers()
    const nextTracks: Array<{ uri: string; provider: string }> = [
      { uri: "spotify:track:ctx-1", provider: "context" },
    ]
    let playbackSettled = false
    const clearQueue = vi.fn(async () => {
      for (let i = nextTracks.length - 1; i >= 0; i -= 1) {
        if (nextTracks[i].provider === "queue") nextTracks.splice(i, 1)
      }
    })
    const addToQueue = vi.fn(async (items: Array<{ uri: string }>) => {
      if (!playbackSettled) return
      nextTracks.unshift(...items.map((item) => ({ ...item, provider: "queue" })))
    })
    const play = vi.fn(async () => {
      setTimeout(() => {
        playbackSettled = true
      }, 250)
    })

    vi.stubGlobal("Spicetify", {
      Queue: { nextTracks },
      Player: {
        data: { item: { uri: "spotify:track:seed" }, context: { uri: "spotify:album:seed" } },
        getShuffle: () => false,
      },
      URI: {
        Type: {
          PLAYLIST: "playlist",
          PLAYLIST_V2: "playlist-v2",
          ALBUM: "album",
          ARTIST: "artist",
        },
        fromString: (uri: string) => ({ type: uri.split(":")[1] }),
      },
      Platform: { PlayerAPI: { play, clearQueue, addToQueue } },
    })

    const pending = playSeedAndQueue(
      "spotify:track:seed",
      ["spotify:track:mix-1", "spotify:track:mix-2"],
      { uri: "spotify:album:seed", url: "context://spotify:album:seed" }
    )
    await vi.advanceTimersByTimeAsync(QUEUE_TIMING.afterPlayDelayMs + 500)
    const commit = await pending

    expect(commit.verified).toBe(true)
    expect(addToQueue).toHaveBeenCalledTimes(1)
    expect(nextTracks.slice(0, 2).map((entry) => entry.uri)).toEqual([
      "spotify:track:mix-1",
      "spotify:track:mix-2",
    ])
  })
  it("does not fail a replace when Spotify accepts the clear but the local snapshot never updates", async () => {
    vi.useFakeTimers()
    const nextTracks: Array<{ uri: string; provider: string }> = [
      { uri: "spotify:track:old", provider: "queue" },
    ]
    const clearQueue = vi.fn(async () => undefined)
    const addToQueue = vi.fn(async (items: Array<{ uri: string }>) => {
      nextTracks.splice(0, nextTracks.length, ...items.map((i) => ({ ...i, provider: "queue" })))
    })
    vi.stubGlobal("Spicetify", {
      Queue: { nextTracks },
      Player: { data: { item: { uri: "spotify:track:current" } }, getShuffle: () => false },
      Platform: { PlayerAPI: { clearQueue, addToQueue } },
    })
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined)

    const pending = replaceUpcomingQueue("spotify:track:current", ["spotify:track:new"])
    await vi.advanceTimersByTimeAsync(10_000)
    const commit = await pending

    expect(commit.verified).toBe(true)
    expect(clearQueue).toHaveBeenCalledTimes(2)
    expect(addToQueue).toHaveBeenCalledTimes(1)
    warn.mockRestore()
  })

  describe("against a lagging Spotify", () => {
    const uris = (...ids: string[]) => ids.map((id) => `spotify:track:${id}`)
    const current = "spotify:track:current"

    it("replace does not re-add stale queued tracks when the clear lags", async () => {
      vi.useFakeTimers()
      const fake = createFakeSpotify({ playing: current, queued: uris("old-a", "old-b") })
      fake.install()

      const pending = replaceUpcomingQueue(current, uris("new-1", "new-2"))
      await vi.advanceTimersByTimeAsync(5_000)
      const commit = await pending

      expect(commit.verified).toBe(true)
      expect(fake.queued()).toEqual(uris("new-1", "new-2"))
    })

    it("replace continues when queue_update never arrives for a clear", async () => {
      vi.useFakeTimers()
      const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined)
      const fake = createFakeSpotify({
        playing: current,
        queued: uris("old-a", "old-b"),
        dropWhileStale: true,
      })
      fake.install()
      fake.nextTrack()

      const pending = replaceUpcomingQueue(fake.playing(), uris("new-1", "new-2"))
      await vi.advanceTimersByTimeAsync(10_000)
      const commit = await pending

      expect(commit.verified).toBe(true)
      expect(fake.operations.map((entry) => entry.op)).toEqual(["clear", "clear", "add"])
      expect(fake.queued()).toEqual(uris("new-1", "new-2"))
      warn.mockRestore()
    })

    it("fresh takeover accepts a context tail after the full mix", async () => {
      vi.useFakeTimers()
      const fake = createFakeSpotify({
        playing: current,
        queued: uris("old"),
        contextTail: uris("ctx-1", "ctx-2"),
      })
      fake.install()

      const pending = replaceUpcomingQueueForNewMix(current, uris("new-1", "new-2"))
      await vi.advanceTimersByTimeAsync(10_000)
      const commit = await pending

      expect(commit.verified).toBe(true)
      expect(fake.upcoming()).toEqual(uris("new-1", "new-2", "ctx-1", "ctx-2"))
    })

    it("fresh takeover verifies from Spotify's internal queue state before the public queue hydrates", async () => {
      vi.useFakeTimers()
      const fake = createFakeSpotify({
        playing: current,
        queued: uris("old"),
        publicQueueHydrated: false,
      })
      fake.install()

      const pending = replaceUpcomingQueueForNewMix(current, uris("new-1", "new-2"))
      await vi.advanceTimersByTimeAsync(10_000)
      const commit = await pending

      expect(commit.verified).toBe(true)
      expect(fake.queued()).toEqual(uris("new-1", "new-2"))
    })
  })

  describe("failure reasons", () => {
    it("a clear that Spotify rejects fails the replace with reason queue_replace_failed", async () => {
      vi.stubGlobal("Spicetify", {
        Queue: { nextTracks: [] },
        Player: { data: { item: { uri: "spotify:track:current" } }, getShuffle: () => false },
        Platform: {
          PlayerAPI: {
            clearQueue: async () => Promise.reject(new Error("nope")),
            addToQueue: async () => undefined,
          },
        },
      })

      await expect(
        replaceUpcomingQueueForNewMix("spotify:track:current", ["spotify:track:new"])
      ).rejects.toMatchObject({ code: "SERVICE_UNAVAILABLE", reason: "queue_replace_failed" })
    })

    it("a stuck queue clear times out with reason queue_timeout", async () => {
      vi.useFakeTimers()
      stubNeverSettlingPlayer()
      const pending = replaceQueue(["spotify:track:a"])
      const assertion = expect(pending).rejects.toMatchObject({ reason: "queue_timeout" })
      await vi.advanceTimersByTimeAsync(10_000)
      await assertion
    })
  })
})
