

export abstract class BaseStorage {
  public abstract get(key: string): Promise<any>;

  public abstract set(key: string, value: any): Promise<void>;

  public abstract delete(key: string): Promise<void>;

  public abstract clear(): Promise<void>;

  public abstract has(key: string): Promise<boolean>;

  /** Every key that starts with `prefix` */
  public abstract keys(prefix: string): Promise<string[]>;
}