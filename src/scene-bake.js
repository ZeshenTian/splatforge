import { Matrix4, Quaternion, Vector3 } from 'three';
import { rotateBakedSpzSH } from './object-sh.js';

export const maxBakeBytes = 50 * 1024 * 1024;

// Warmed LOD scenes can have released the base record array. Exports always
// decode those original records again, independently of the display quality.
async function fullScan(world, spark) {
  if (world.visual?.packedSplats?.packedArray?.length) return world.visual;
  const scan = new spark.SplatMesh({
    fileBytes: new Uint8Array(await world.background.arrayBuffer()),
    fileName: world.background.name, lod: false,
  });
  try {
    await scan.initialized;
    return scan;
  } catch (error) {
    scan.dispose();
    throw error;
  }
}

async function filteredSpz(world, spark, clip, position, rotation, scale, bits) {
  const scan = await fullScan(world, spark);
  let output;
  try {
    const source = scan.packedSplats;
    output = new spark.PackedSplats({
      maxSplats: source.numSplats, splatEncoding: source.splatEncoding ?? spark.defines.DEFAULT_SPLAT_ENCODING,
    });
    const bands = [1,2,3].filter(i => source.extra['sh'+i]).map(i => ({
      from:source.extra['sh'+i], to:output.ensureSplatsSh(i,source.numSplats), stride:i===1 ? 2 : 4,
    }));
    source.forEachSplat((i, center, radii, quat, opacity, color) => {
      center.multiplyScalar(scale).applyQuaternion(rotation).add(position);
      if (!clip.containsPoint(center)) return;
      const dest = output.numSplats;
      output.pushSplat(center, radii.multiplyScalar(scale), quat.premultiply(rotation), opacity, color);
      for (const {from,to,stride} of bands) {
        for (let k=0;k<stride;k++) to[dest*stride+k] = from[i*stride+k];
      }
    });
    if (!output.numSplats) throw new Error('烘焙裁切范围内没有高斯点。');
    const degree = source.getNumSh();
    return { bytes: spark.writeSpz(output, degree, bits).fileBytes, degree };
  } finally {
    output?.dispose();
    if (scan !== world.visual) scan.dispose();
  }
}

async function spzDegree(file) {
  const reader = file.stream().pipeThrough(new DecompressionStream('gzip')).getReader();
  const header = new Uint8Array(16);
  let n=0;
  try {
    while(n<header.length) {
      const {value,done}=await reader.read();
      if(done) throw new Error('SPZ 文件头不完整。');
      const bytes=value.subarray(0,header.length-n);
      header.set(bytes,n);
      n+=bytes.length;
    }
  } finally { await reader.cancel(); }
  return header[12];
}

export async function bakeSceneSpz(world,matrix) {
  if(world.background.size>maxBakeBytes) throw new Error('烘焙支持 50 MiB 以内的扫描。请使用原始扫描导出。');
  const position=new Vector3(),rotation=new Quaternion(),scale=new Vector3();
  matrix.decompose(position,rotation,scale);
  const uniform=new Matrix4().compose(position,rotation,new Vector3().setScalar(scale.x));
  if (!(scale.x>0) || uniform.elements.some((v,i)=>!Number.isFinite(v) || Math.abs(v-matrix.elements[i])>1e-5))
    throw new Error('烘焙需要等比缩放和正交旋转。请使用原始扫描导出。');
  const clip=world.coreBounds.clone().applyMatrix4(matrix);
  // Keep the nearby environment around the measured foreground. Safe camera
  // bounds restrict movement independently and do not cut away nearby scenery.
  clip.expandByScalar(Math.max(1,clip.getSize(new Vector3()).length()*.5));
  const largest=Math.max(1,...clip.min.toArray().map(Math.abs),...clip.max.toArray().map(Math.abs));
  const bits=Math.min(12,Math.floor(Math.log2(8388607/largest)));
  if(bits<0) throw new Error('世界坐标超出 SPZ 位置精度范围。');
  const spark=await import('@sparkjsdev/spark');
  let bytes, degree;
  // In Spark 2.2 the native transformer works on third-order SPZ but traps
  // on nonempty zero-order scans. Its crop planes use transformed coordinates.
  if (/\.spz$/i.test(world.background.name) && await spzDegree(world.background)===3) {
    degree = 3;
    const input=new Uint8Array(await world.background.arrayBuffer());
    const transform={translate:position.toArray(),quaternion:rotation.toArray(),scale:scale.x};
    ({fileBytes:bytes}=await spark.transcodeSpz({
      inputs:[{fileBytes:input,pathOrUrl:world.background.name,transform}],
      clipXyz:{min:clip.min.toArray(),max:clip.max.toArray()},maxSh:3,fractionalBits:bits,
    }));
  } else {
    ({ bytes, degree } = await filteredSpz(world,spark,clip,position,rotation,scale.x,bits));
  }
  // Both encoders rotate the Gaussian geometry but leave view-dependent SH in source axes.
  const litBytes = await rotateBakedSpzSH(bytes, rotation.toArray(), degree);
  return new File([litBytes],world.background.name.replace(/\.[^.]+$/,'')+'-baked.spz');
}
