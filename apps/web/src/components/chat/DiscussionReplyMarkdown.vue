<script setup lang="ts">
import MarkdownRender, { useSmoothMarkdownStream, type NodeRendererProps } from 'markstream-vue';
import { computed, watch } from 'vue';
import 'markstream-vue/index.css';

const props = defineProps<{ source: string; animate: boolean; final: boolean }>();

const prefersReducedMotion =
  typeof window !== 'undefined' && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
const withoutImages: NonNullable<NodeRendererProps['customMarkdownIt']> = (md) =>
  md.disable('image');
const pace = computed(() => props.animate && !prefersReducedMotion);
const stream = useSmoothMarkdownStream({
  minCharsPerSecond: 45,
  maxCharsPerSecond: 320,
  maxCharsPerCommit: 16,
  flushOnFinish: false,
});

watch(
  [() => props.source, () => props.final, pace],
  ([source, final, animate]) => {
    if (!animate) return;

    stream.enqueue(source.slice(stream.source.value.length));
    if (final) stream.finish({ flush: false });
  },
  { immediate: true }
);

const content = computed(() => (pace.value ? stream.visible.value : props.source));
const final = computed(() => (pace.value ? stream.final.value : props.final));
</script>

<template>
  <MarkdownRender
    class="discussion-reply-markdown"
    mode="chat"
    :content="content"
    :final="final"
    :smooth-streaming="false"
    :typewriter="pace && !final ? 'simple' : false"
    :render-code-blocks-as-pre="true"
    :show-tooltips="false"
    :custom-markdown-it="withoutImages"
    html-policy="escape"
  />
</template>

<style scoped>
.discussion-reply-markdown {
  color: inherit;
  overflow-wrap: anywhere;
}
</style>
