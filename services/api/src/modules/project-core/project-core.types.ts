export type ProjectRole = 'owner' | 'editor' | 'viewer';

export interface ProjectRecord {
  id: string;
  name: string;
  description: string;
  createdAt: Date;
  updatedAt: Date;
}

export interface ProjectMember {
  userId: string;
  projectId: string;
  role: ProjectRole;
  createdAt: Date;
}
