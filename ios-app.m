// Эко Чат для iPhone — нативная обёртка вокруг веб-приложения.
// При первом запуске спрашивает адрес сервера (или берёт его из сборки),
// дальше открывает его во встроенном WKWebView с доступом к камере и микрофону.
#import <UIKit/UIKit.h>
#import <WebKit/WebKit.h>

static NSString *const kServerKey = @"EcoServerURL";

static NSString *Esc(NSString *s) {
    if (![s isKindOfClass:[NSString class]]) return @"";
    s = [s stringByReplacingOccurrencesOfString:@"&" withString:@"&amp;"];
    s = [s stringByReplacingOccurrencesOfString:@"<" withString:@"&lt;"];
    s = [s stringByReplacingOccurrencesOfString:@">" withString:@"&gt;"];
    s = [s stringByReplacingOccurrencesOfString:@"\"" withString:@"&quot;"];
    return [s stringByReplacingOccurrencesOfString:@"'" withString:@"&#39;"];
}

static NSString *const kSetupHTML =
@"<!DOCTYPE html><html lang='ru'><head><meta charset='utf-8'>"
"<meta name='viewport' content='width=device-width,initial-scale=1,viewport-fit=cover'>"
"<style>"
"*{box-sizing:border-box}html,body{margin:0;height:100%}"
"body{background:#0f3d2a;color:#eafbe9;font:17px/1.45 -apple-system,system-ui,sans-serif;display:flex;flex-direction:column;justify-content:center;padding:calc(24px + env(safe-area-inset-top)) 24px calc(24px + env(safe-area-inset-bottom))}"
".w{max-width:420px;width:100%;margin:0 auto}"
"svg{width:84px;height:84px;display:block;margin:0 auto 10px}"
"h1{text-align:center;font-size:38px;font-weight:900;margin:0 0 6px;letter-spacing:-.5px}"
"p{margin:0 0 18px;text-align:center;opacity:.85}"
"input{width:100%;min-height:52px;border-radius:16px;border:2px solid #2e6b4e;background:#0b2e20;color:#fff;font-size:17px;padding:12px 14px;outline:none}"
"input:focus{border-color:#46c47a}"
"button{width:100%;min-height:52px;border:0;border-radius:999px;background:#1f8a4c;color:#fff;font-size:17px;font-weight:800;margin-top:12px}"
"button.g{background:transparent;box-shadow:inset 0 0 0 2px #46c47a}"
".e{color:#ffb4a8;font-weight:700;text-align:center;margin:14px 0 0}"
".h{font-size:14px;opacity:.7;margin-top:18px}"
"</style></head><body><div class='w'>"
"<svg viewBox='0 0 48 48'><path d='M24 4C12 4 5 12.5 5 23c0 4 1.2 7.7 3.4 10.7L6 43l9.5-2.6c2.6 1.3 5.5 2 8.5 2 12 0 19-8.5 19-19V4z' fill='#46c47a'/><path d='M14 31c5-9 12-15 22-19M21 22c2 2.5 2.5 5 2 8M28 17c2 2 3 4 3 6.5' fill='none' stroke='#0f3d2a' stroke-width='3' stroke-linecap='round'/></svg>"
"<h1>Эко Чат</h1><p>Введите адрес вашего сервера</p>"
"<form id='f'><input id='u' type='url' inputmode='url' autocapitalize='off' autocorrect='off' spellcheck='false' placeholder='https://eco-chat-xxxx.onrender.com' value='{{URL}}'>"
"<button>Подключиться</button></form>"
"{{RETRY}}<div class='e'>{{ERR}}</div>"
"<p class='h'>Это ссылка, по которой открывается ваш Эко Чат в браузере.</p></div>"
"<script>"
"var post=function(o){window.webkit.messageHandlers.eco.postMessage(o)};"
"document.getElementById('f').onsubmit=function(e){e.preventDefault();post({act:'set',url:document.getElementById('u').value})};"
"var r=document.getElementById('r');if(r)r.onclick=function(){post({act:'retry'})};"
"</script></body></html>";

@interface EcoViewController : UIViewController <WKNavigationDelegate, WKUIDelegate, WKScriptMessageHandler>
@property (nonatomic, strong) WKWebView *web;
@property (nonatomic, copy) NSString *server;
@end

@implementation EcoViewController

- (UIStatusBarStyle)preferredStatusBarStyle { return UIStatusBarStyleLightContent; }

- (void)viewDidLoad {
    [super viewDidLoad];
    UIColor *deep = [UIColor colorWithRed:15/255.0 green:61/255.0 blue:42/255.0 alpha:1];
    self.view.backgroundColor = deep;

    WKWebViewConfiguration *cfg = [[WKWebViewConfiguration alloc] init];
    cfg.allowsInlineMediaPlayback = YES;
    cfg.mediaTypesRequiringUserActionForPlayback = WKAudiovisualMediaTypeNone;
    [cfg.userContentController addScriptMessageHandler:self name:@"eco"];
    WKUserScript *flag = [[WKUserScript alloc] initWithSource:@"window.ecoApp={ios:true,version:'1.0'};"
                                                injectionTime:WKUserScriptInjectionTimeAtDocumentStart
                                             forMainFrameOnly:YES];
    [cfg.userContentController addUserScript:flag];

    self.web = [[WKWebView alloc] initWithFrame:self.view.bounds configuration:cfg];
    self.web.autoresizingMask = UIViewAutoresizingFlexibleWidth | UIViewAutoresizingFlexibleHeight;
    self.web.navigationDelegate = self;
    self.web.UIDelegate = self;
    self.web.opaque = NO;
    self.web.backgroundColor = deep;
    self.web.scrollView.backgroundColor = deep;
    self.web.scrollView.bounces = NO;
    self.web.scrollView.contentInsetAdjustmentBehavior = UIScrollViewContentInsetAdjustmentNever;
    [self.view addSubview:self.web];

    NSString *saved = [[NSUserDefaults standardUserDefaults] stringForKey:kServerKey];
    if (saved.length == 0) {
        id def = [[NSBundle mainBundle] objectForInfoDictionaryKey:@"EcoDefaultServer"];
        if ([def isKindOfClass:[NSString class]]) saved = def;
    }
    if (saved.length > 0) [self openServer:saved];
    else [self showSetup:nil];
}

- (void)showSetup:(NSString *)error {
    NSString *html = [kSetupHTML stringByReplacingOccurrencesOfString:@"{{URL}}" withString:Esc(self.server ?: @"")];
    html = [html stringByReplacingOccurrencesOfString:@"{{ERR}}" withString:Esc(error ?: @"")];
    NSString *retry = (error.length > 0 && self.server.length > 0) ? @"<button id='r' class='g'>Повторить</button>" : @"";
    html = [html stringByReplacingOccurrencesOfString:@"{{RETRY}}" withString:retry];
    [self.web loadHTMLString:html baseURL:nil];
}

- (void)openServer:(NSString *)raw {
    NSString *u = [raw stringByTrimmingCharactersInSet:[NSCharacterSet whitespaceAndNewlineCharacterSet]];
    NSString *low = u.lowercaseString;
    if (![low hasPrefix:@"http://"] && ![low hasPrefix:@"https://"]) u = [@"https://" stringByAppendingString:u];
    while ([u hasSuffix:@"/"]) u = [u substringToIndex:u.length - 1];
    NSURL *url = [NSURL URLWithString:[u stringByAppendingString:@"/"]];
    if (url == nil || url.host.length == 0 || [url.host rangeOfString:@"."].location == NSNotFound) {
        [self showSetup:@"Похоже, адрес введён с ошибкой. Пример: https://eco-chat-xxxx.onrender.com"];
        return;
    }
    self.server = u;
    [[NSUserDefaults standardUserDefaults] setObject:u forKey:kServerKey];
    [self.web loadRequest:[NSURLRequest requestWithURL:url cachePolicy:NSURLRequestUseProtocolCachePolicy timeoutInterval:90]];
}

- (NSString *)serverHost { return [NSURL URLWithString:self.server ?: @""].host; }

#pragma mark - messages from the page

- (void)userContentController:(WKUserContentController *)uc didReceiveScriptMessage:(WKScriptMessage *)message {
    if (![message.body isKindOfClass:[NSDictionary class]]) return;
    NSDictionary *body = message.body;
    NSString *act = [body[@"act"] isKindOfClass:[NSString class]] ? body[@"act"] : @"";
    if ([act isEqualToString:@"set"]) {
        NSString *url = [body[@"url"] isKindOfClass:[NSString class]] ? body[@"url"] : @"";
        [self openServer:url];
    } else if ([act isEqualToString:@"retry"]) {
        [self openServer:self.server ?: @""];
    } else if ([act isEqualToString:@"server"]) {
        [self showSetup:nil];
    }
}

#pragma mark - navigation

- (void)webView:(WKWebView *)webView decidePolicyForNavigationAction:(WKNavigationAction *)action decisionHandler:(void (^)(WKNavigationActionPolicy))decisionHandler {
    NSURL *u = action.request.URL;
    NSString *scheme = u.scheme.lowercaseString ?: @"";
    BOOL web = [scheme isEqualToString:@"http"] || [scheme isEqualToString:@"https"];
    if ([scheme isEqualToString:@"about"] || [scheme isEqualToString:@"blob"] || [scheme isEqualToString:@"data"]) {
        decisionHandler(WKNavigationActionPolicyAllow); return;
    }
    BOOL sameHost = web && u.host != nil && [u.host isEqualToString:[self serverHost]];
    if (action.targetFrame == nil || (!sameHost && (!web || action.navigationType == WKNavigationTypeLinkActivated))) {
        // links to other sites, mail and phone open outside the app
        [[UIApplication sharedApplication] openURL:u options:@{} completionHandler:nil];
        decisionHandler(WKNavigationActionPolicyCancel); return;
    }
    decisionHandler(WKNavigationActionPolicyAllow);
}

- (void)loadFailed:(NSError *)error {
    if ([error.domain isEqualToString:NSURLErrorDomain] && error.code == NSURLErrorCancelled) return;
    if ([error.domain isEqualToString:@"WebKitErrorDomain"] && error.code == 102) return; // interrupted by policy change
    NSString *host = [self serverHost] ?: @"сервер";
    [self showSetup:[NSString stringWithFormat:@"Не удалось подключиться к %@. Проверьте адрес и интернет. Бесплатный сервер может просыпаться около минуты — нажмите «Повторить».", host]];
}

- (void)webView:(WKWebView *)webView didFailProvisionalNavigation:(WKNavigation *)navigation withError:(NSError *)error { [self loadFailed:error]; }
- (void)webView:(WKWebView *)webView didFailNavigation:(WKNavigation *)navigation withError:(NSError *)error { [self loadFailed:error]; }
- (void)webViewWebContentProcessDidTerminate:(WKWebView *)webView { [webView reload]; }

#pragma mark - camera and microphone for voice messages and circles

- (void)webView:(WKWebView *)webView requestMediaCapturePermissionForOrigin:(WKSecurityOrigin *)origin initiatedByFrame:(WKFrameInfo *)frame type:(WKMediaCaptureType)type decisionHandler:(void (^)(WKPermissionDecision))decisionHandler API_AVAILABLE(ios(15.0)) {
    BOOL ours = origin.host.length > 0 && [origin.host isEqualToString:[self serverHost]];
    decisionHandler(ours ? WKPermissionDecisionGrant : WKPermissionDecisionDeny);
}

#pragma mark - JavaScript dialogs

- (void)webView:(WKWebView *)webView runJavaScriptAlertPanelWithMessage:(NSString *)message initiatedByFrame:(WKFrameInfo *)frame completionHandler:(void (^)(void))completionHandler {
    UIAlertController *a = [UIAlertController alertControllerWithTitle:nil message:message preferredStyle:UIAlertControllerStyleAlert];
    [a addAction:[UIAlertAction actionWithTitle:@"OK" style:UIAlertActionStyleDefault handler:^(UIAlertAction *x) { completionHandler(); }]];
    [self presentViewController:a animated:YES completion:nil];
}

- (void)webView:(WKWebView *)webView runJavaScriptConfirmPanelWithMessage:(NSString *)message initiatedByFrame:(WKFrameInfo *)frame completionHandler:(void (^)(BOOL))completionHandler {
    UIAlertController *a = [UIAlertController alertControllerWithTitle:nil message:message preferredStyle:UIAlertControllerStyleAlert];
    [a addAction:[UIAlertAction actionWithTitle:@"Отмена" style:UIAlertActionStyleCancel handler:^(UIAlertAction *x) { completionHandler(NO); }]];
    [a addAction:[UIAlertAction actionWithTitle:@"OK" style:UIAlertActionStyleDefault handler:^(UIAlertAction *x) { completionHandler(YES); }]];
    [self presentViewController:a animated:YES completion:nil];
}

@end

#pragma mark - app & scene

@interface EcoSceneDelegate : UIResponder <UIWindowSceneDelegate>
@property (nonatomic, strong) UIWindow *window;
@end

@implementation EcoSceneDelegate
- (void)scene:(UIScene *)scene willConnectToSession:(UISceneSession *)session options:(UISceneConnectionOptions *)connectionOptions {
    if (![scene isKindOfClass:[UIWindowScene class]]) return;
    self.window = [[UIWindow alloc] initWithWindowScene:(UIWindowScene *)scene];
    self.window.rootViewController = [[EcoViewController alloc] init];
    [self.window makeKeyAndVisible];
}
@end

@interface EcoAppDelegate : UIResponder <UIApplicationDelegate>
@end

@implementation EcoAppDelegate
- (BOOL)application:(UIApplication *)application didFinishLaunchingWithOptions:(NSDictionary *)launchOptions { return YES; }
- (UISceneConfiguration *)application:(UIApplication *)application configurationForConnectingSceneSession:(UISceneSession *)session options:(UISceneConnectionOptions *)options {
    UISceneConfiguration *c = [[UISceneConfiguration alloc] initWithName:@"Default" sessionRole:session.role];
    c.delegateClass = [EcoSceneDelegate class];
    return c;
}
@end

int main(int argc, char *argv[]) {
    @autoreleasepool {
        return UIApplicationMain(argc, argv, nil, NSStringFromClass([EcoAppDelegate class]));
    }
}
