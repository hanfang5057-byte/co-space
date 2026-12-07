import {
  SpaceService,
  documentFromMarkdown,
} from '../../packages/storage-sqlite/src/space-service.ts';
import { CollaborationStore } from '../../packages/storage-sqlite/src/collaboration-store.ts';
export { SpaceService, CollaborationStore, documentFromMarkdown };
export function createServices(home: string) {
  const space = new SpaceService(home);
  const collaboration = new CollaborationStore(home);
  return {
    space,
    collaboration,
    close() {
      collaboration.close();
      space.close();
    },
  };
}
