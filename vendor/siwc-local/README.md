# Sign in with ChatGPT local runtime

Vendored from OpenAI's sign-in-with-chatgpt-devkit, commit
`0a36fefeb913055c8c7a1a29b63d82b96b2e841a`, `packages/local/src`.
Source: https://github.com/openai/sign-in-with-chatgpt-devkit
The official package is private and not published to npm. The readable compiled
JavaScript and declarations are included here so `npm ci` needs no build scripts.
The upstream noncommercial LICENSE accompanies the snapshot.

Local change: `StreamResponseOptions.reasoningEffort?: 'low'` is forwarded as
`reasoning: { effort: 'low' }` in `responses.create`. No authentication, refresh,
encryption, or authorization validation behavior was changed. The TypeScript
compiler was 5.9.3 with ES2023, NodeNext and strict settings. Runtime dependency
versions are pinned in package.json and the application's package-lock.json.
