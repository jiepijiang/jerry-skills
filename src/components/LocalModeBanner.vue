<script setup>
import AppIcon from './AppIcon.vue'
import { READY, fallbackActive } from '@/lib/skills-api'
</script>

<template>
  <!--
    未配置 Supabase 时的显式提示。
    「看着像发出去了、其实只存在本机」是这个站点最容易让人误解的失败模式，
    所以这里不用一句 console.warn 打发，而是在页面上一直挂着。
  -->
  <div v-if="!READY" class="local-banner" role="status">
    <AppIcon name="info" :size="16" />
    <span>
      当前是<b>本地演示模式</b>（未配置 Supabase）：上传的技能只存在这台机器的浏览器里，
      别人看不到，下载量也不会真的累计。
    </span>
  </div>

  <!--
    已配置后端、但后端连不上（域名解析失败 / 5xx / 函数不存在）时的降级提示。
    同样是「不能假装它是真的」：列表里是站内内置目录，下载量 / 评分只记在本机。
  -->
  <div v-else-if="fallbackActive" class="local-banner" role="status">
    <AppIcon name="info" :size="16" />
    <span>
      后端暂时不可用（连接不上数据库），当前显示的是站内<b>内置目录</b>：
      上传与站主删除不可用，下载量、安装量与评分只记在这台浏览器里。
    </span>
  </div>
</template>

<style scoped>
.local-banner {
  align-items: center;
  background: #ffb0201f;
  border: 1px solid #ffb02066;
  border-radius: 9px;
  color: #ffd489;
  display: flex;
  font-size: 13px;
  gap: 8px;
  line-height: 1.5;
  margin-bottom: 18px;
  padding: 10px 13px;
}

.local-banner svg {
  fill: #ffb020;
  flex-shrink: 0;
}

.local-banner b {
  font-weight: 700;
}
</style>
