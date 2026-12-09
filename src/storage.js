const { S3Client, PutObjectCommand, GetObjectCommand, DeleteObjectCommand } = require("@aws-sdk/client-s3");
const { getSignedUrl } = require("@aws-sdk/s3-request-presigner");

function createStorage(config) {
  const client = new S3Client({ region: config.awsRegion });
  return {
    enabled: Boolean(config.s3Bucket),
    async createUploadUrl({ key, mimeType, fileSize }) {
      return getSignedUrl(client, new PutObjectCommand({
        Bucket: config.s3Bucket,
        Key: key,
        ContentType: mimeType,
        ContentLength: fileSize,
      }), { expiresIn: 300 });
    },
    async createDownloadUrl(key) {
      return getSignedUrl(client, new GetObjectCommand({ Bucket: config.s3Bucket, Key: key }), { expiresIn: 900 });
    },
    async deleteObject(key) {
      return client.send(new DeleteObjectCommand({ Bucket: config.s3Bucket, Key: key }));
    },
  };
}

module.exports = { createStorage };
