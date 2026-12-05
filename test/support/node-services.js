import { SpaceService, documentFromMarkdown } from '../../packages/review-core/src/space-service.js';
import { CollaborationStore } from '../../packages/review-core/src/collaboration-store.js';
export { SpaceService, CollaborationStore, documentFromMarkdown };
export function createServices(home) {
  const space = new SpaceService(home);
  const collaboration = new CollaborationStore(home);
  return { space, collaboration, close() { collaboration.close(); space.close(); } };
}
