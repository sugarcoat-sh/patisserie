import { followDemo } from './demo-frame'
import { offerDownloads } from './downloads'
import { packBoxes } from './containers'
import { tieMachines } from './mesh'

/* The landing page works without any of this: each adds to what's in index.html, and none needs another */
followDemo(document.querySelector<HTMLElement>('[data-demo]')!)
packBoxes(document.querySelector<HTMLElement>('.kitchen')!)
tieMachines(document.querySelector<HTMLElement>('.machines')!)
void offerDownloads()
