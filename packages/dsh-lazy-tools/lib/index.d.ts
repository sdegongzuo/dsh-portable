export interface LazyCapabilitySpec {
  readonly id: string
  readonly label: string
  readonly summary: string
  readonly tools: readonly string[]
  readonly toolPrefixes: readonly string[]
  readonly sections: readonly string[]
  readonly detectSections?: readonly string[]
  readonly contexts: readonly string[]
  readonly interceptTools: readonly string[]
}

export declare const name: string
export declare const inject: readonly string[]
export declare const CAPABILITIES: readonly LazyCapabilitySpec[]
export declare const CATALOG_SECTION_NAME: string
export declare const EXTERNAL_SDK_DELTA_SECTION_NAME: string
export declare const ACTIVATOR_TOOL_NAME: string
export declare function extractSdkDelta(baseSdk: string, fullSdk: string): string
export declare function compactToolsSdk(sdkText: string): string
export declare function stripManagedToolsFromSdk(sdkText: string, managedToolNames: Iterable<string>): string
export declare function apply(ctx: unknown): Promise<void>

declare const plugin: {
  readonly name: string
  readonly inject: readonly string[]
  readonly apply: typeof apply
}
export default plugin
