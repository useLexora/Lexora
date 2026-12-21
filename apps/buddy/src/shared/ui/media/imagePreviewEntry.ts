import { createApp } from 'vue'
import ImagePreviewWindow from './ImagePreviewWindow.vue'
import '@/theme/index.scss'
import 'virtual:uno.css'

createApp(ImagePreviewWindow, { session: window.location.hash.slice(1) }).mount('#app')
