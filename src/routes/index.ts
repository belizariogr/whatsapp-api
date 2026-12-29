import { Hono } from 'hono';
import type { AuthVariables } from '../middleware/auth.ts';
import { authMiddleware } from '../middleware/auth.ts';
import { requireServiceKey } from '../middleware/service-key.ts';
import loginRoute from './login.route.ts';
import logoutRoute from './logout.route.ts';
import unregisterRoute from './unregister.route.ts';
import statusRoute from './status.route.ts';
import messagesTextRoute from './messages-text.route.ts';
import messagesLinkRoute from './messages-link.route.ts';
import messagesImageRoute from './messages-image.route.ts';
import messagesMediaRoute from './messages-media.route.ts';
import messagesPdfRoute from './messages-pdf.route.ts';
import messagesLinkButtonRoute from './messages-link-button.route.ts';
import messagesBulkRoute from './messages-bulk.route.ts';
import messagesLastReceivedRoute from './messages-last-received.route.ts';
import messagesReadRoute from './messages-read.route.ts';
import chatsRoute from './chats.route.ts';

const app = new Hono<{ Variables: AuthVariables }>();

const protectedRoutes = new Hono<{ Variables: AuthVariables }>();
protectedRoutes.use('*', authMiddleware);
// Stored conversations: only the calling backend, never a browser holding a session token
protectedRoutes.use('/chats/*', requireServiceKey());
protectedRoutes.on('GET', ['/messages', '/messages/*'], requireServiceKey());

protectedRoutes.route('/', loginRoute);
protectedRoutes.route('/', logoutRoute);
protectedRoutes.route('/', unregisterRoute);
protectedRoutes.route('/', statusRoute);
protectedRoutes.route('/', messagesTextRoute);
protectedRoutes.route('/', messagesLinkRoute);
protectedRoutes.route('/', messagesImageRoute);
protectedRoutes.route('/', messagesPdfRoute);
protectedRoutes.route('/', messagesMediaRoute);
protectedRoutes.route('/', messagesLinkButtonRoute);
protectedRoutes.route('/', messagesBulkRoute);
protectedRoutes.route('/', messagesLastReceivedRoute);
// After last-received so the static path wins over /messages/:messageId
protectedRoutes.route('/', messagesReadRoute);
protectedRoutes.route('/', chatsRoute);

app.route('/', protectedRoutes);

export default app;
