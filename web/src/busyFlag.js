import { ref } from 'vue'
// true while the user is mid-task in a way a page reload would interrupt (bulk upload)
export const uploadBusy = ref(false)
