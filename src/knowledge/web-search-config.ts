import { PublicHttpFetcher } from "./http-fetcher.ts";
import { parseProviderOrder, type PublicSearchProvider } from "./search-provider.ts";
import { TavilySearch } from "./tavily.ts";
import { TinyFishSearchProvider } from "./tinyfish.ts";
import { CompositeWebSearch } from "./web-search-pipeline.ts";

export function createConfiguredWebSearch(env: NodeJS.ProcessEnv = process.env, fetcher = new PublicHttpFetcher()): CompositeWebSearch {
  const providers: PublicSearchProvider[] = [];
  for (const id of parseProviderOrder(env.QQBOT_WEB_SEARCH_PROVIDERS)) {
    if (id === "tavily") providers.push(new TavilySearch({ apiKey: env.TAVILY_API_KEY, includeRawContent: false, extractFallback: true }, fetcher));
    else providers.push(new TinyFishSearchProvider({ apiKey: env.TINYFISH_API_KEY, extractFallback: true }, fetcher));
  }
  return new CompositeWebSearch({ providers, extractFallback: true }, fetcher);
}