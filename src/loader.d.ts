import type { Box3, Group, Mesh, Vector3, WebGLRenderer } from 'three';
import type { SplatMesh } from '@sparkjsdev/spark';

export interface WorldWalkerPosition {
  x: number;
  y: number;
  z: number;
}

export interface WorldWalkerColliderStats {
  floorTris: number;
  wallBoxes: number;
  floorLayers: number;
  rampTris?: number;
  wallBoxesByLayer?: number[];
  cellSize?: number;
  rows?: number;
  cols?: number;
}

export interface WorldWalkerSafeBounds {
  minX: number;
  maxX: number;
  minZ: number;
  maxZ: number;
}

export interface WorldWalkerManifest {
  format: 'splatforge' | 'world-walker';
  version: 1;
  background: string;
  collider: string;
  matrix: number[];
  props: { file: string; matrix: number[] }[];
  spawn?: WorldWalkerPosition;
  coordinateSystem?: 'y-up';
  unit?: 'meter';
  colliderStats?: WorldWalkerColliderStats;
  safeBounds?: WorldWalkerSafeBounds;
}

export interface WorldWalkerLoadOptions {
  /** Supply this to attach a SparkRenderer. Omit if the host already renders Spark splats. */
  renderer?: WebGLRenderer;
  showColliders?: boolean;
  /** Add receivers for shadows from host lights and meshes. */
  shadowCatcher?: boolean;
  lod?: boolean | 'auto';
}

export interface LoadedWorldWalker {
  root: Group;
  splats: SplatMesh;
  colliders: Group;
  floorMeshes: Mesh[];
  wallMeshes: Mesh[];
  props: Group;
  spawn: WorldWalkerPosition;
  bounds: Box3;
  safeBounds: WorldWalkerSafeBounds | null;
  shadowCatcher: Group | null;
  manifest: WorldWalkerManifest;
  dispose(): Promise<void>;
}

export function loadWorldBundle(
  source: string | URL | Blob | File | ArrayBuffer | Uint8Array,
  options?: WorldWalkerLoadOptions,
): Promise<LoadedWorldWalker>;

export interface SplatObjectManifest {
  format: 'splatforge-object' | 'world-walker-object';
  version: 1;
  kind: 'object';
  coordinateSystem: 'y-up';
  unit: 'meter';
  pivot: 'bottom-center';
  splat: string;
  collider: 'collider.glb';
  matrix: number[];
  dimensionsMeters: [number, number, number];
  splatCount: number;
  sourceName?: string;
  cropBoxNormalized?: { min: number[]; max: number[] };
}

export interface LoadedSplatObject {
  root: Group;
  splats: SplatMesh;
  colliderMesh: Mesh;
  bounds: Box3;
  dimensions: Vector3;
  manifest: SplatObjectManifest;
  dispose(): Promise<void>;
}

export function loadSplatObject(
  source: string | URL | Blob | File | ArrayBuffer | Uint8Array,
  options?: { renderer?: WebGLRenderer; showCollider?: boolean; castShadow?: boolean; lod?: boolean | 'auto' },
): Promise<LoadedSplatObject>;

export type {
  WorldWalkerPosition as SplatForgePosition,
  WorldWalkerColliderStats as SplatForgeColliderStats,
  WorldWalkerSafeBounds as SplatForgeSafeBounds,
  WorldWalkerManifest as SplatForgeManifest,
  WorldWalkerLoadOptions as SplatForgeLoadOptions,
  LoadedWorldWalker as LoadedSplatForge,
};
