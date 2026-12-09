import { describe, expect } from "bun:test"
import { Effect, Layer, Tracer } from "effect"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { Database } from "@opencode/core/database/database"
import { Bus } from "@opencode/core/bus"
import { Global } from "@opencode/util/global"
import { Location } from "@opencode/core/location"
import { LocationServiceMap } from "@opencode/core/location-services"
import { AbsolutePath } from "@opencode/core/schema"
import { tempGlobalLayer } from "./fixture/global"
import { offlineModels } from "./fixture/models"
import { tmpdirScoped } from "./fixture/tmpdir"
import { testEffect } from "./lib/effect"

const spans: Tracer.NativeSpan[] = []
const tracer = Tracer.make({
  span(options) {
    const span = new Tracer.NativeSpan(options)
    spans.push(span)
    return span
  },
})

const layer = AppNodeBuilder.build(LayerNode.group([Database.node, Bus.node, LocationServiceMap.node]), [
  Global.node.replace(tempGlobalLayer),
  offlineModels,
]).pipe(Layer.provide(Layer.succeed(Tracer.Tracer, tracer)))

const it = testEffect(layer)

describe("location build timing", () => {
  it.effect("spans the first build of a location and not a reuse", () =>
    Effect.gen(function* () {
      const tmp = yield* tmpdirScoped()
      const ref = Location.Ref.make({ directory: AbsolutePath.make(tmp.path) })
      const map = yield* LocationServiceMap.Service

      yield* map.contextEffect(ref)
      yield* map.contextEffect(ref)

      // A retained Location never rebuilds, so one observed span means one cold build.
      const builds = spans.filter((span) => span.name === "Location.build")
      expect(builds).toHaveLength(1)
      expect(builds[0]?.attributes.get("location.directory")).toBe(tmp.path)
      expect(builds[0]?.attributes.get("location.workspace_id")).toBe("implicit-local")
    }),
  )
})
