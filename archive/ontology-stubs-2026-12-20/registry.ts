
import { z } from 'zod';

export const ObjectTypeSchema = z.object({
  id: z.string(),
  name: z.string(),
  version: z.number(),
  properties: z.record(z.string(), z.string()), // property name to type
  primaryKey: z.string(),
  metadata: z.record(z.string(), z.string()).optional(),
});

export type ObjectType = z.infer<typeof ObjectTypeSchema>;

export class OntologyRegistry {
  private objectTypes: Map<string, ObjectType> = new Map();

  registerObjectType(type: ObjectType) {
    const validation = ObjectTypeSchema.safeParse(type);
    if (!validation.success) {
      throw new Error(`Invalid ObjectType: ${validation.error.message}`);
    }
    this.objectTypes.set(type.id, type);
  }

  getObjectType(id: string): ObjectType | undefined {
    return this.objectTypes.get(id);
  }
}
