
import { OntologyRegistry } from '../src/ontology/registry';

describe('OntologyRegistry', () => {
  it('should register a valid ObjectType', () => {
    const registry = new OntologyRegistry();
    const type = {
      id: 'mind',
      name: 'Mind',
      version: 1,
      properties: { name: 'string', status: 'string' },
      primaryKey: 'id',
    };
    registry.registerObjectType(type);
    expect(registry.getObjectType('mind')).toEqual(type);
  });

  it('should throw on invalid ObjectType', () => {
    const registry = new OntologyRegistry();
    const type = {
      id: 'invalid',
      // missing name, version, etc.
    };
    expect(() => registry.registerObjectType(type as any)).toThrow();
  });
});
