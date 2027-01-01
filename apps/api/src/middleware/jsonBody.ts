import express, { type Request } from 'express';

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Request {
      rawBody?: Buffer;
    }
  }
}

/**
 * JSON body পার্সার। NetliPay-এর webhook সই হুবহু পাঠানো body-র ওপর হয়, তাই ওই
 * পথে পার্স করার আগের আসল বাইটগুলোও রেখে দিই।
 */
export const jsonBody = express.json({
  limit: '2mb',
  verify: (req, _res, buf) => {
    if (req.url?.includes('/netlipay')) (req as Request).rawBody = buf;
  },
});
