import { createApp } from 'vue'
import App from './App.vue'
import { initUpdates } from './update'

initUpdates()
createApp(App).mount('#app')
