import { b2Bucket } from './b2.js';
import { isLocal } from './core.js';

// 同一 Worker 实例内提供本地临时桶。只用于回环开发，不持久化任何内容。
export function memoryBucket() {
  const blobs = new Map();
  const jobs = new Map();
  const asBlob = async value => value instanceof Blob ? value : new Response(value).blob();
  return {
    verify(rows) {
      if (jobs.size || blobs.size !== rows.length || new Set(rows.map(r=>r.object_key)).size !== rows.length ||
          rows.some(r=>blobs.get(r.object_key)?.size!==r.size)) throw Error('临时桶与元数据不一致');
    },
    async put(key,value) { blobs.set(key,await asBlob(value)); },
    async get(key,{range}={}) {
      const blob=blobs.get(key);
      if (!blob) return null;
      const part=range ? blob.slice(range.offset,range.offset+range.length) : blob;
      return {size:blob.size,body:part.stream(),arrayBuffer:()=>part.arrayBuffer()};
    },
    async delete(keys) { for (const key of [keys].flat()) blobs.delete(key); },
    async createMultipartUpload(key) {
      const uploadId=crypto.randomUUID();
      jobs.set(uploadId,{key,parts:new Map()});
      return this.resumeMultipartUpload(key,uploadId);
    },
    resumeMultipartUpload(key,uploadId) {
      function parts() {
        const job=jobs.get(uploadId);
        if (!job || job.key!==key) throw Error('上传不存在');
        return job.parts;
      }
      return {
        uploadId,
        async uploadPart(partNumber,data) {
          const etag='"'+crypto.randomUUID()+'"';
          parts().set(partNumber,{etag,blob:await asBlob(data)});
          return {partNumber,etag};
        },
        async complete(list) {
          const blobsInOrder=list.map(({partNumber,etag},i)=>{
            const part=parts().get(partNumber);
            if (part.etag!==etag || (i<list.length-1 && part.blob.size<5*1024**2)) throw Error('分片不符');
            return part.blob;
          });
          blobs.set(key,new Blob(blobsInOrder));
          jobs.delete(uploadId);
        },
        async abort() { if (jobs.get(uploadId)?.key===key) jobs.delete(uploadId); }
      };
    }
  };
}

let localBucket;
export function withBucket(env,url) {
  if (env.BUCKET) return env;
  const local = env.LOCAL_BUCKET === '1' && url && isLocal(url);
  const bucket = local ? (localBucket ??= memoryBucket()) : b2Bucket(env);
  return Object.assign(Object.create(env), { BUCKET:bucket });
}
