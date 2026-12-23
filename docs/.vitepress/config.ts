import { defineConfig } from 'vitepress'
import llmstxt, { copyOrDownloadAsMarkdownButtons } from 'vitepress-plugin-llms'

const description = 'Durable JavaScript workflows for .NET. Write AI agents and long-running business processes as async JavaScript; your app stores the state and resumes it.'

export default defineConfig({
  title: 'Jint Workflows',
  description,
  base: '/',
  srcExclude: ['README.md'],
  // The playground is a static app in public/playground/, outside VitePress, and
  // may not be built yet. Every other link must resolve.
  ignoreDeadLinks: [/^\/playground\//],
  head: [
    ['link', { rel: 'icon', href: 'https://raw.githubusercontent.com/FoundatioFx/Foundatio/main/media/foundatio-icon.png', type: 'image/png' }],
    ['meta', { name: 'theme-color', content: '#3c8772' }]
  ],
  markdown: {
    config(md) {
      // ```mermaid blocks render as diagrams in the browser (see theme/Mermaid.vue).
      const fence = md.renderer.rules.fence!
      md.renderer.rules.fence = (tokens, idx, options, env, self) => {
        const token = tokens[idx]
        if (token.info.trim() === 'mermaid') {
          return `<Mermaid code="${encodeURIComponent(token.content)}" />`
        }
        return fence(tokens, idx, options, env, self)
      }
      md.use(copyOrDownloadAsMarkdownButtons)
    }
  },
  vite: {
    // Mermaid's chunks are large, but they load only on pages with a diagram.
    build: { chunkSizeWarningLimit: 2000 },
    plugins: [
      llmstxt({
        domain: 'https://workflow.foundatio.dev',
        description,
        excludeIndexPage: false
      })
    ]
  },
  themeConfig: {
    logo: {
      light: 'https://raw.githubusercontent.com/FoundatioFx/Foundatio/master/media/foundatio.svg',
      dark: 'https://raw.githubusercontent.com/FoundatioFx/Foundatio/master/media/foundatio-dark-bg.svg'
    },
    siteTitle: 'Jint Workflows',
    nav: [
      { text: 'Guide', link: '/guide/getting-started', activeMatch: '^/guide/' },
      { text: 'Examples', link: '/examples/', activeMatch: '^/examples/' },
      // A static page outside VitePress: target makes it a full page load.
      { text: 'Playground', link: '/playground/', target: '_self' },
      { text: 'Designer', link: '/playground/designer/', target: '_self' },
      { text: 'GitHub', link: 'https://github.com/FoundatioFx/Jint.Workflows' }
    ],
    sidebar: {
      '/guide/': [
        {
          text: 'Introduction',
          items: [
            { text: 'Getting Started', link: '/guide/getting-started' },
            { text: 'How It Works', link: '/guide/how-it-works' },
            { text: 'Visual Designer', link: '/guide/visual-designer' }
          ]
        },
        {
          text: 'Building Workflows',
          items: [
            { text: 'Step Functions', link: '/guide/step-functions' },
            { text: 'Suspending Execution', link: '/guide/suspending' },
            { text: 'Passing .NET Objects', link: '/guide/live-objects' },
            { text: 'HTTP with fetch', link: '/guide/fetch' },
            { text: 'Continue As New', link: '/guide/continue-as-new' }
          ]
        },
        {
          text: 'AI',
          items: [
            { text: 'AI Agents', link: '/guide/ai-agents' },
            { text: 'Using with AI Assistants', link: '/guide/ai-assistants' }
          ]
        },
        {
          text: 'Operating Workflows',
          items: [
            { text: 'Versioning', link: '/guide/versioning' },
            { text: 'Testing Script Changes', link: '/guide/testing' },
            { text: 'Security', link: '/guide/security' }
          ]
        }
      ],
      '/examples/': [
        {
          text: 'Examples',
          items: [
            { text: 'Overview', link: '/examples/' },
            { text: 'Hello, durable world', link: '/examples/hello' },
            { text: 'AI reply with human approval', link: '/examples/ai-approval' },
            { text: 'Onboarding drip emails', link: '/examples/drip' },
            { text: 'Durable retries', link: '/examples/retries' },
            { text: 'AI agent patterns', link: '/examples/agent' },
            { text: 'Daily digest', link: '/examples/daily-digest' }
          ]
        }
      ]
    },
    socialLinks: [
      { icon: 'github', link: 'https://github.com/FoundatioFx/Jint.Workflows' },
      { icon: 'discord', link: 'https://discord.gg/6HxgFCx' }
    ],
    footer: {
      message: 'Released under the Apache-2.0 License.',
      copyright: 'Copyright © 2026 Foundatio'
    },
    editLink: {
      pattern: 'https://github.com/FoundatioFx/Jint.Workflows/edit/main/docs/:path'
    },
    search: {
      provider: 'local'
    }
  }
})
