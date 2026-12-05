import { SpaceService, documentFromMarkdown } from '../../packages/review-core/src/space-service.js';
import { CollaborationStore } from '../../packages/review-core/src/collaboration-store.js';
export { SpaceService, CollaborationStore, documentFromMarkdown };
export function createServices(home) { return { space: new SpaceService(home), collaboration: new CollaborationStore(home) }; }
