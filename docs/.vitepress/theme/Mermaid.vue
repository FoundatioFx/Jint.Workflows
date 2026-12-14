<script setup lang="ts">
// Renders a ```mermaid block (see the fence rule in config.ts). Mermaid is loaded on
// demand in the browser and re-renders when the color scheme changes.
import { onMounted, ref, watch } from 'vue'
import { useData } from 'vitepress'

const props = defineProps<{ code: string }>()
const { isDark } = useData()
const svg = ref('')
const failed = ref(false)
const source = decodeURIComponent(props.code)
let renders = 0

async function render() {
  const id = `mermaid-${Math.random().toString(36).slice(2)}-${++renders}`
  try {
    const { default: mermaid } = await import('mermaid')
    mermaid.initialize({
      startOnLoad: false,
      securityLevel: 'strict',
      theme: isDark.value ? 'dark' : 'default'
    })
    svg.value = (await mermaid.render(id, source)).svg
    failed.value = false
  } catch (err) {
    console.error('Mermaid failed to render a diagram', err)
    failed.value = true
  }
}

onMounted(render)
watch(isDark, render)
</script>

<template>
  <div class="mermaid-diagram">
    <pre v-if="failed"><code>{{ source }}</code></pre>
    <div v-else v-html="svg" />
  </div>
</template>
