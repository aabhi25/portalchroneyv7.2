import { useState, useEffect, useRef, lazy, Suspense } from "react";
import { useRoute } from "wouter";
import { useQuery } from "@tanstack/react-query";
import { apiRequest } from "@/lib/queryClient";
import { Card, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { 
  AlertCircle, Send, Loader2, Sparkles, Lock, Camera, X, Globe, 
  ChevronDown, MoreVertical, Plus, History, Scale, Image as ImageIcon 
} from "lucide-react";
import { ProductCard } from "@/components/ProductCard";
import { ConversationStarters } from "@/components/ConversationStarters";
import { UrgencyOfferWidget } from "@/components/UrgencyOfferWidget";
import { useUrgencyOffer } from "@/hooks/useUrgencyOffer";
import { useToast } from "@/hooks/use-toast";
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';

const FormStep = lazy(() => import('@/components/FormStep').then(m => ({ default: m.FormStep })));
const AppointmentCalendar = lazy(() => import('@/components/AppointmentCalendar').then(m => ({ default: m.AppointmentCalendar })));
const VoiceMode = lazy(() => import('@/components/VoiceMode').then(m => ({ default: m.VoiceMode })));
const ProductCarousel = lazy(() => import('@/components/ProductCarousel').then(m => ({ default: m.ProductCarousel })));
const ProductComparisonView = lazy(() => import('@/components/ProductComparisonView').then(m => ({ default: m.ProductComparisonView })));

// Animated typing indicator with rotating messages
const TYPING_MESSAGES = [
  "Thinking...",
  "Finding the best answer...",
  "Almost there...",
];

const TypingIndicator = () => {
  const [messageIndex, setMessageIndex] = useState(0);
  const [isVisible, setIsVisible] = useState(true);

  useEffect(() => {
    const interval = setInterval(() => {
      setIsVisible(false);
      setTimeout(() => {
        setMessageIndex((prev) => (prev + 1) % TYPING_MESSAGES.length);
        setIsVisible(true);
      }, 200);
    }, 2500);

    return () => clearInterval(interval);
  }, []);

  return (
    <div className="flex items-center gap-2">
      <div className="flex items-center gap-1">
        <div className="w-1.5 h-1.5 bg-gray-400 rounded-full animate-bounce" style={{ animationDelay: '0ms' }}></div>
        <div className="w-1.5 h-1.5 bg-gray-400 rounded-full animate-bounce" style={{ animationDelay: '150ms' }}></div>
        <div className="w-1.5 h-1.5 bg-gray-400 rounded-full animate-bounce" style={{ animationDelay: '300ms' }}></div>
      </div>
      <span 
        className={`text-sm text-gray-500 italic transition-opacity duration-200 ${isVisible ? 'opacity-100' : 'opacity-0'}`}
      >
        {TYPING_MESSAGES[messageIndex]}
      </span>
    </div>
  );
};

interface ProductPagination {
  currentPage: number;
  totalPages: number;
  totalItems: number;
  itemsPerPage: number;
  hasMore: boolean;
}

interface AppointmentSlotsData {
  slots: Array<{
    date: string;
    time: string;
    available: boolean;
  }>;
  timezone: string;
  duration: number;
  serviceType?: string;
}

interface FormStepData {
  stepIndex: number;
  totalSteps: number;
  question: string;
  inputType: 'text' | 'number' | 'email' | 'phone' | 'date' | 'select' | 'multiselect';
  options?: string[];
  required?: boolean;
  placeholder?: string;
  journeyId?: string;
  conversationId?: string;
}

interface ChatMessage {
  id: string;
  role: 'user' | 'assistant';
  content: string;
  timestamp: Date;
  products?: any[];
  matchedProducts?: any[];
  pagination?: ProductPagination;
  searchQuery?: string;
  imageUrl?: string;
  appointmentSlots?: AppointmentSlotsData;
}

interface ConversationItem {
  id: string;
  preview: string;
  timestamp: Date;
  messageCount: number;
}

interface PublicChatData {
  businessAccount: {
    id: string;
    name: string;
    website: string;
    description: string;
  };
  websiteAnalysis: {
    analyzedContent: any;
  } | null;
  widgetSettings: {
    chatColor: string;
    chatColorEnd: string;
    widgetHeaderText: string;
    currency: string;
    avatarType?: string;
    avatarUrl?: string;
    conversationStarters?: string;
    conversationStartersEnabled?: string;
    languageSelectorEnabled?: string;
    availableLanguages?: string;
    quickBrowseEnabled?: string;
    quickBrowseButtons?: string;
    visualSearchEnabled?: string;
    productComparisonEnabled?: string;
    voiceModeEnabled?: string;
  } | null;
  hasPassword: boolean;
}

const LANGUAGE_CONFIG: { [key: string]: { name: string; nativeName: string; flag: string } } = {
  'auto': { name: 'Auto Detect', nativeName: 'Auto', flag: '🌐' },
  'en': { name: 'English', nativeName: 'English', flag: '🇺🇸' },
  'hi': { name: 'Hindi', nativeName: 'हिन्दी', flag: '🇮🇳' },
  'kn': { name: 'Kannada', nativeName: 'ಕನ್ನಡ', flag: '🇮🇳' },
  'ta': { name: 'Tamil', nativeName: 'தமிழ்', flag: '🇮🇳' },
  'te': { name: 'Telugu', nativeName: 'తెలుగు', flag: '🇮🇳' },
  'mr': { name: 'Marathi', nativeName: 'मराठी', flag: '🇮🇳' },
  'bn': { name: 'Bengali', nativeName: 'বাংলা', flag: '🇮🇳' },
  'gu': { name: 'Gujarati', nativeName: 'ગુજરાતી', flag: '🇮🇳' },
  'ml': { name: 'Malayalam', nativeName: 'മലയാളം', flag: '🇮🇳' },
  'pa': { name: 'Punjabi', nativeName: 'ਪੰਜਾਬੀ', flag: '🇮🇳' },
  'or': { name: 'Odia', nativeName: 'ଓଡ଼ିଆ', flag: '🇮🇳' },
  'as': { name: 'Assamese', nativeName: 'অসমীয়া', flag: '🇮🇳' },
  'ur': { name: 'Urdu', nativeName: 'اردو', flag: '🇵🇰' },
  'ne': { name: 'Nepali', nativeName: 'नेपाली', flag: '🇳🇵' },
  'si': { name: 'Sinhala', nativeName: 'සිංහල', flag: '🇱🇰' },
  'es': { name: 'Spanish', nativeName: 'Español', flag: '🇪🇸' },
  'fr': { name: 'French', nativeName: 'Français', flag: '🇫🇷' },
  'de': { name: 'German', nativeName: 'Deutsch', flag: '🇩🇪' },
  'it': { name: 'Italian', nativeName: 'Italiano', flag: '🇮🇹' },
  'pt': { name: 'Portuguese', nativeName: 'Português', flag: '🇵🇹' },
  'nl': { name: 'Dutch', nativeName: 'Nederlands', flag: '🇳🇱' },
  'pl': { name: 'Polish', nativeName: 'Polski', flag: '🇵🇱' },
  'ru': { name: 'Russian', nativeName: 'Русский', flag: '🇷🇺' },
  'uk': { name: 'Ukrainian', nativeName: 'Українська', flag: '🇺🇦' },
  'cs': { name: 'Czech', nativeName: 'Čeština', flag: '🇨🇿' },
  'ro': { name: 'Romanian', nativeName: 'Română', flag: '🇷🇴' },
  'hu': { name: 'Hungarian', nativeName: 'Magyar', flag: '🇭🇺' },
  'el': { name: 'Greek', nativeName: 'Ελληνικά', flag: '🇬🇷' },
  'sv': { name: 'Swedish', nativeName: 'Svenska', flag: '🇸🇪' },
  'da': { name: 'Danish', nativeName: 'Dansk', flag: '🇩🇰' },
  'no': { name: 'Norwegian', nativeName: 'Norsk', flag: '🇳🇴' },
  'fi': { name: 'Finnish', nativeName: 'Suomi', flag: '🇫🇮' },
  'tr': { name: 'Turkish', nativeName: 'Türkçe', flag: '🇹🇷' },
  'ar': { name: 'Arabic', nativeName: 'العربية', flag: '🇸🇦' },
  'he': { name: 'Hebrew', nativeName: 'עברית', flag: '🇮🇱' },
  'fa': { name: 'Persian', nativeName: 'فارسی', flag: '🇮🇷' },
  'zh': { name: 'Chinese (Simplified)', nativeName: '简体中文', flag: '🇨🇳' },
  'zh-TW': { name: 'Chinese (Traditional)', nativeName: '繁體中文', flag: '🇹🇼' },
  'ja': { name: 'Japanese', nativeName: '日本語', flag: '🇯🇵' },
  'ko': { name: 'Korean', nativeName: '한국어', flag: '🇰🇷' },
  'vi': { name: 'Vietnamese', nativeName: 'Tiếng Việt', flag: '🇻🇳' },
  'th': { name: 'Thai', nativeName: 'ไทย', flag: '🇹🇭' },
  'id': { name: 'Indonesian', nativeName: 'Bahasa Indonesia', flag: '🇮🇩' },
  'ms': { name: 'Malay', nativeName: 'Bahasa Melayu', flag: '🇲🇾' },
  'tl': { name: 'Filipino', nativeName: 'Tagalog', flag: '🇵🇭' },
  'sw': { name: 'Swahili', nativeName: 'Kiswahili', flag: '🇰🇪' },
  'af': { name: 'Afrikaans', nativeName: 'Afrikaans', flag: '🇿🇦' },
  'am': { name: 'Amharic', nativeName: 'አማርኛ', flag: '🇪🇹' },
  'my': { name: 'Burmese', nativeName: 'ဗမာ', flag: '🇲🇲' },
  'km': { name: 'Khmer', nativeName: 'ភាសាខ្មែរ', flag: '🇰🇭' },
  'lo': { name: 'Lao', nativeName: 'ລາວ', flag: '🇱🇦' }
};

export default function PublicChat() {
  const [, params] = useRoute("/public-chat/:token");
  const token = params?.token;
  const { toast } = useToast();

  const [message, setMessage] = useState("");
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [isLoading, setIsLoading] = useState(false);
  const [streamingMessageId, setStreamingMessageId] = useState<string | null>(null);
  
  const [selectedLanguage, setSelectedLanguage] = useState<string>('auto');
  const [isLanguageDropdownOpen, setIsLanguageDropdownOpen] = useState(false);
  const [isMenuOpen, setIsMenuOpen] = useState(false);
  const [isHistoryPanelOpen, setIsHistoryPanelOpen] = useState(false);
  const [conversationsList, setConversationsList] = useState<ConversationItem[]>([]);
  const [isLoadingConversations, setIsLoadingConversations] = useState(false);
  
  const [selectedImage, setSelectedImage] = useState<File | null>(null);
  const [imagePreviewUrl, setImagePreviewUrl] = useState<string | null>(null);
  const [isUploadingImage, setIsUploadingImage] = useState(false);
  
  const [activeFormStep, setActiveFormStep] = useState<FormStepData | null>(null);
  const [activeJourneyId, setActiveJourneyId] = useState<string | null>(null);
  
  const [compareProducts, setCompareProducts] = useState<Set<string>>(new Set());
  const [allProducts, setAllProducts] = useState<any[]>([]);
  const [showComparisonView, setShowComparisonView] = useState(false);
  
  const [featuredProducts, setFeaturedProducts] = useState<any[]>([]);
  const [featuredProductsTitle, setFeaturedProductsTitle] = useState<string>('Featured Products');
  
  const [isVoiceModeOpen, setIsVoiceModeOpen] = useState(false);

  const messagesEndRef = useRef<HTMLDivElement>(null);
  const messagesContainerRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const languageDropdownRef = useRef<HTMLDivElement>(null);
  const menuDropdownRef = useRef<HTMLDivElement>(null);
  const sessionIdRef = useRef<string>(crypto.randomUUID());
  const conversationIdRef = useRef<string>('');
  const sendMessageRef = useRef<((msg?: string) => Promise<void>) | null>(null);

  const [isPasswordVerified, setIsPasswordVerified] = useState(false);
  const [passwordInput, setPasswordInput] = useState("");
  const [passwordError, setPasswordError] = useState("");
  const [isVerifyingPassword, setIsVerifyingPassword] = useState(false);

  const { data, isLoading: dataLoading, error } = useQuery<PublicChatData>({
    queryKey: [`/api/public-chat/${token}`],
    queryFn: async () => {
      return await apiRequest("GET", `/api/public-chat/${token}`);
    },
    enabled: !!token,
  });

  const businessAccountId = data?.businessAccount?.id;
  const chatColor = data?.widgetSettings?.chatColor || "#9333ea";
  const chatColorEnd = data?.widgetSettings?.chatColorEnd || "#3b82f6";
  const currency = data?.widgetSettings?.currency || "USD";

  const {
    activeOffer,
    redeemOffer,
    dismissOffer,
    acknowledgeRedemption,
    checkMessageIntent,
  } = useUrgencyOffer({
    businessAccountId,
    sessionId: sessionIdRef.current,
    enabled: !!businessAccountId && messages.length >= 2,
  });

  const conversationStarters = data?.widgetSettings?.conversationStarters 
    ? (() => { try { return JSON.parse(data.widgetSettings.conversationStarters); } catch { return []; } })()
    : [];
  const showStarters = data?.widgetSettings?.conversationStartersEnabled !== 'false' && conversationStarters.length > 0;
  const userMessages = messages.filter(m => m.role === 'user');
  const shouldShowStarters = showStarters && userMessages.length === 0 && !isLoading;

  const languageSelectorEnabled = data?.widgetSettings?.languageSelectorEnabled !== 'false';
  const availableLanguages: string[] = data?.widgetSettings?.availableLanguages 
    ? (() => { try { return JSON.parse(data.widgetSettings.availableLanguages); } catch { return ['auto', 'en', 'hi', 'kn', 'ta', 'mr']; } })()
    : ['auto', 'en', 'hi', 'kn', 'ta', 'mr'];

  const visualSearchEnabled = data?.widgetSettings?.visualSearchEnabled === 'true';
  const productComparisonEnabled = data?.widgetSettings?.productComparisonEnabled === 'true';
  const voiceModeEnabled = data?.widgetSettings?.voiceModeEnabled === 'true';

  const quickBrowseEnabled = data?.widgetSettings?.quickBrowseEnabled === 'true';
  const quickBrowseButtons = data?.widgetSettings?.quickBrowseButtons
    ? (() => { try { return JSON.parse(data.widgetSettings.quickBrowseButtons); } catch { return []; } })()
    : [];

  const currencySymbols: Record<string, string> = {
    USD: "$", EUR: "€", GBP: "£", JPY: "¥", CNY: "¥", INR: "₹", AUD: "A$",
    CAD: "C$", CHF: "CHF", SEK: "kr", NZD: "NZ$", SGD: "S$", HKD: "HK$",
    NOK: "kr", MXN: "$", BRL: "R$", ZAR: "R", KRW: "₩", TRY: "₺",
    RUB: "₽", IDR: "Rp", THB: "฿", MYR: "RM"
  };
  const currencySymbol = currencySymbols[currency] || "$";

  useEffect(() => {
    if (token) {
      const verified = sessionStorage.getItem(`public-chat-verified-${token}`);
      if (verified === 'true') {
        setIsPasswordVerified(true);
      }
    }
  }, [token]);

  useEffect(() => {
    if (data && (!data.hasPassword || isPasswordVerified)) {
      loadIntroMessage();
    }
  }, [data, isPasswordVerified, selectedLanguage]);

  useEffect(() => {
    const handleClickOutside = (event: MouseEvent) => {
      if (languageDropdownRef.current && !languageDropdownRef.current.contains(event.target as Node)) {
        setIsLanguageDropdownOpen(false);
      }
    };
    if (isLanguageDropdownOpen) {
      document.addEventListener('mousedown', handleClickOutside);
    }
    return () => document.removeEventListener('mousedown', handleClickOutside);
  }, [isLanguageDropdownOpen]);

  useEffect(() => {
    const handleClickOutside = (event: MouseEvent) => {
      if (menuDropdownRef.current && !menuDropdownRef.current.contains(event.target as Node)) {
        setIsMenuOpen(false);
      }
    };
    if (isMenuOpen) {
      document.addEventListener('mousedown', handleClickOutside);
    }
    return () => document.removeEventListener('mousedown', handleClickOutside);
  }, [isMenuOpen]);

  const handleCompareToggle = (productId: string) => {
    setCompareProducts(prev => {
      const next = new Set(prev);
      if (next.has(productId)) {
        next.delete(productId);
      } else if (next.size < 3) {
        next.add(productId);
      }
      return next;
    });
    
    messages.forEach(msg => {
      const products = [...(msg.products || []), ...(msg.matchedProducts || [])];
      products.forEach(p => {
        if (p.id === productId && !allProducts.find(ap => ap.id === productId)) {
          setAllProducts(prev => [...prev, p]);
        }
      });
    });
  };

  const handleQuickBrowse = (action: string) => {
    if (sendMessageRef.current) {
      sendMessageRef.current(action);
    }
  };

  const handleNewChat = async () => {
    const newSessionId = crypto.randomUUID();
    sessionIdRef.current = newSessionId;
    conversationIdRef.current = '';
    
    setMessages([]);
    setIsMenuOpen(false);
    setCompareProducts(new Set());
    setAllProducts([]);
    setShowComparisonView(false);
    setActiveFormStep(null);
    setActiveJourneyId(null);
    
    await loadIntroMessage();
  };

  const loadConversationHistory = async () => {
    if (!token) return;
    
    setIsLoadingConversations(true);
    try {
      const response = await fetch(`/api/public-chat/${token}/conversations?sessionId=${encodeURIComponent(sessionIdRef.current)}`, {
        credentials: 'include'
      });
      if (response.ok) {
        const data = await response.json();
        setConversationsList(data.conversations || []);
      }
    } catch (error) {
      console.error('Failed to load conversations:', error);
    } finally {
      setIsLoadingConversations(false);
    }
  };

  const handleOpenHistory = () => {
    setIsMenuOpen(false);
    setIsHistoryPanelOpen(true);
    loadConversationHistory();
  };

  const handleLoadConversation = async (convId: string) => {
    if (!token) return;
    
    try {
      const response = await fetch(`/api/public-chat/${token}/history?conversationId=${encodeURIComponent(convId)}`, {
        credentials: 'include'
      });
      
      if (response.ok) {
        const data = await response.json();
        if (data.messages && data.messages.length > 0) {
          const restoredMessages: ChatMessage[] = data.messages.map((msg: any) => ({
            id: msg.id,
            role: msg.role as 'user' | 'assistant',
            content: msg.content,
            timestamp: new Date(msg.timestamp)
          }));
          setMessages(restoredMessages);
          
          if (data.conversationId) {
            conversationIdRef.current = data.conversationId;
          }
          
          setIsHistoryPanelOpen(false);
          toast({
            title: "Conversation Loaded",
            description: "Previous conversation restored",
          });
        }
      }
    } catch (error) {
      console.error('Failed to load conversation:', error);
      toast({
        title: "Error",
        description: "Failed to load conversation",
        variant: "destructive",
      });
    }
  };

  const verifyPassword = async () => {
    if (!passwordInput.trim() || !token) return;

    try {
      setIsVerifyingPassword(true);
      setPasswordError("");

      const response = await fetch(`/api/public-chat/${token}/verify-password`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ password: passwordInput }),
        credentials: 'include'
      });

      const result = await response.json();

      if (!response.ok || !result.verified) {
        setPasswordError("Incorrect password. Please try again.");
        return;
      }

      sessionStorage.setItem(`public-chat-verified-${token}`, 'true');
      setIsPasswordVerified(true);
      setPasswordInput("");
    } catch (error) {
      setPasswordError("Failed to verify password. Please try again.");
    } finally {
      setIsVerifyingPassword(false);
    }
  };

  const handlePasswordKeyPress = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'Enter') {
      verifyPassword();
    }
  };

  const loadIntroMessage = async () => {
    if (!token) return;
    
    try {
      const langParam = selectedLanguage && selectedLanguage !== 'auto' ? `?language=${encodeURIComponent(selectedLanguage)}` : '';
      const response = await fetch(`/api/public-chat/${token}/intro${langParam}`, {
        credentials: 'include'
      });
      
      if (!response.ok) {
        throw new Error(`API returned ${response.status}`);
      }
      
      const introData = await response.json();
      
      if (introData.formStep) {
        setActiveFormStep(introData.formStep);
        if (introData.journeyId) {
          setActiveJourneyId(introData.journeyId);
        }
      } else if (introData.intro) {
        setMessages([{
          id: '1',
          role: 'assistant',
          content: introData.intro,
          timestamp: new Date()
        }]);
      }
    } catch (error) {
      console.error('Failed to load intro:', error);
      setMessages([{
        id: '1',
        role: 'assistant',
        content: `Hey there! Welcome to ${data?.businessAccount.name}—happy to help you find exactly what you're looking for. 😊`,
        timestamp: new Date()
      }]);
    }
  };

  const animateTyping = (
    fullText: string, 
    messageId: string, 
    products?: any[], 
    pagination?: ProductPagination, 
    searchQuery?: string,
    appointmentSlots?: AppointmentSlotsData
  ) => {
    const words = fullText.split(' ');
    let currentIndex = 0;

    setMessages(prev => prev.map(msg => 
      msg.id === messageId 
        ? { ...msg, content: '', products, pagination, searchQuery, appointmentSlots }
        : msg
    ));

    const typingInterval = setInterval(() => {
      if (currentIndex < words.length) {
        const currentText = words.slice(0, currentIndex + 1).join(' ');
        setMessages(prev => 
          prev.map(msg => 
            msg.id === messageId 
              ? { ...msg, content: currentText }
              : msg
          )
        );
        currentIndex++;
      } else {
        clearInterval(typingInterval);
        setStreamingMessageId(null);
      }
    }, 60);
  };

  const handleImageSelect = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;

    if (!file.type.startsWith('image/')) {
      toast({
        title: 'Invalid file',
        description: 'Please select an image file',
        variant: 'destructive'
      });
      return;
    }

    setSelectedImage(file);
    const previewUrl = URL.createObjectURL(file);
    setImagePreviewUrl(previewUrl);
  };

  const clearSelectedImage = () => {
    setSelectedImage(null);
    if (imagePreviewUrl) {
      URL.revokeObjectURL(imagePreviewUrl);
      setImagePreviewUrl(null);
    }
    if (fileInputRef.current) {
      fileInputRef.current.value = '';
    }
  };

  const uploadAndMatchImage = async () => {
    if (!selectedImage || !token) return;

    setIsUploadingImage(true);
    setIsLoading(true);

    try {
      const userMessageId = Date.now().toString();
      const userMessage: ChatMessage = {
        id: userMessageId,
        role: 'user',
        content: 'Find products similar to this image',
        imageUrl: imagePreviewUrl || undefined,
        timestamp: new Date()
      };
      setMessages(prev => [...prev, userMessage]);

      const formData = new FormData();
      formData.append('image', selectedImage);

      const uploadResponse = await fetch(`/api/public-chat/${token}/upload-image`, {
        method: 'POST',
        body: formData,
        credentials: 'include'
      });

      if (!uploadResponse.ok) {
        throw new Error('Failed to upload image');
      }

      const uploadResult = await uploadResponse.json();
      const uploadedImageUrl = uploadResult.imageUrl;

      setMessages(prev => prev.map(msg => 
        msg.id === userMessageId 
          ? { ...msg, imageUrl: uploadedImageUrl }
          : msg
      ));

      const aiMessageId = (Date.now() + 1).toString();
      setStreamingMessageId(aiMessageId);
      setMessages(prev => [...prev, {
        id: aiMessageId,
        role: 'assistant',
        content: 'Analyzing your image...',
        timestamp: new Date()
      }]);

      const matchResponse = await fetch(`/api/public-chat/${token}/match-products`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ imageUrl: uploadedImageUrl }),
        credentials: 'include'
      });

      if (!matchResponse.ok) {
        throw new Error('Failed to find matching products');
      }

      const matchResult = await matchResponse.json();

      let matchedProducts = matchResult.matches || [];
      if (matchResult.exactMatch) {
        const exactMatchId = matchResult.exactMatch.id;
        const filteredMatches = matchedProducts.filter((m: any) => m.id !== exactMatchId);
        matchedProducts = [matchResult.exactMatch, ...filteredMatches];
      }
      
      let responseContent = '';
      if (matchResult.imageDescription) {
        responseContent = `I can see: ${matchResult.imageDescription}\n\n`;
      }

      if (matchedProducts.length > 0) {
        responseContent += `Here are some similar products from our catalog:`;
      } else {
        responseContent += "I couldn't find any matching products in our catalog. Would you like to describe what you're looking for?";
      }

      setMessages(prev => prev.map(msg => 
        msg.id === aiMessageId 
          ? { 
              ...msg, 
              content: responseContent,
              matchedProducts: matchedProducts
            }
          : msg
      ));

      setStreamingMessageId(null);
      clearSelectedImage();

    } catch (error: any) {
      console.error('[Image Match] Error:', error);
      toast({
        title: 'Image search failed',
        description: error.message || 'Failed to search for similar products',
        variant: 'destructive'
      });
    } finally {
      setIsUploadingImage(false);
      setIsLoading(false);
    }
  };

  const sendMessage = async (overrideMessage?: string) => {
    const messageToSend = overrideMessage ?? message;
    if (!messageToSend.trim() || isLoading || !token) return;

    const userMessage: ChatMessage = {
      id: Date.now().toString(),
      role: 'user',
      content: messageToSend.trim(),
      timestamp: new Date()
    };

    setMessages(prev => [...prev, userMessage]);
    setMessage("");
    setIsLoading(true);
    
    checkMessageIntent(messageToSend.trim());
    inputRef.current?.focus();

    const aiMessageId = (Date.now() + 1).toString();
    setStreamingMessageId(aiMessageId);
    setMessages(prev => [...prev, {
      id: aiMessageId,
      role: 'assistant',
      content: '.....',
      timestamp: new Date()
    }]);

    let productsData: any[] | undefined;
    let productsPagination: ProductPagination | undefined;
    let productsSearchQuery: string | undefined;
    let appointmentSlotsData: AppointmentSlotsData | undefined;

    try {
      const response = await fetch(`/api/public-chat/${token}/stream`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'include',
        body: JSON.stringify({ 
          message: userMessage.content,
          sessionId: sessionIdRef.current,
          language: selectedLanguage !== 'auto' ? selectedLanguage : undefined,
        }),
      });

      if (!response.ok) throw new Error('Chat request failed');

      const reader = response.body?.getReader();
      const decoder = new TextDecoder();

      if (!reader) throw new Error('No response reader');

      let streamedContent = '';
      let buffer = '';
      let pendingUpdate = false;

      const updateStreamingMessage = () => {
        if (pendingUpdate) return;
        pendingUpdate = true;
        
        requestAnimationFrame(() => {
          setMessages(prev => {
            const filtered = prev.filter(m => m.id !== aiMessageId);
            return [...filtered, {
              id: aiMessageId,
              role: 'assistant',
              content: streamedContent,
              timestamp: new Date(),
              products: productsData
            }];
          });
          pendingUpdate = false;
        });
      };

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;

        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split('\n');
        buffer = lines.pop() || '';

        for (const line of lines) {
          if (line.startsWith('data: ')) {
            const jsonStr = line.slice(6);
            if (jsonStr === '[DONE]') continue;

            try {
              const data = JSON.parse(jsonStr);
              if (data.type === 'conversation_id') {
                if (data.data) {
                  conversationIdRef.current = data.data;
                }
              } else if (data.type === 'content') {
                streamedContent += data.data;
                updateStreamingMessage();
              } else if (data.type === 'products') {
                const productResponse = JSON.parse(data.data);
                if (Array.isArray(productResponse)) {
                  productsData = productResponse;
                } else {
                  productsData = productResponse.items || [];
                  productsPagination = productResponse.pagination;
                  productsSearchQuery = productResponse.searchQuery;
                }
              } else if (data.type === 'appointment_slots') {
                appointmentSlotsData = JSON.parse(data.data);
                setMessages(prev => prev.map(msg => 
                  msg.id === aiMessageId 
                    ? { ...msg, appointmentSlots: appointmentSlotsData }
                    : msg
                ));
              } else if (data.type === 'form_step') {
                const formStepData = typeof data.data === 'string' ? JSON.parse(data.data) : data.data;
                setActiveFormStep(formStepData);
                if (formStepData.journeyId) {
                  setActiveJourneyId(formStepData.journeyId);
                }
                if (formStepData.conversationId) {
                  conversationIdRef.current = formStepData.conversationId;
                }
              } else if (data.type === 'final') {
                animateTyping(data.data, aiMessageId, productsData, productsPagination, productsSearchQuery, appointmentSlotsData);
              }
            } catch (e) {
              console.error('Failed to parse SSE data:', e);
            }
          }
        }
      }
    } catch (error: any) {
      console.error('Chat error:', error);
      toast({
        title: "Error",
        description: error.message || "Failed to send message",
        variant: "destructive",
      });
      setMessages(prev => prev.map(msg => 
        msg.id === aiMessageId 
          ? { ...msg, content: "Sorry, I'm having trouble connecting right now. Please try again." }
          : msg
      ));
    } finally {
      setIsLoading(false);
      setStreamingMessageId(null);
    }
  };

  sendMessageRef.current = sendMessage;

  const handleFormStepSubmit = async (value: string | string[]) => {
    if (!activeFormStep || !token) return;
    
    const displayValue = Array.isArray(value) ? value.join(', ') : value;
    
    const userMessage: ChatMessage = {
      id: Date.now().toString(),
      role: 'user',
      content: displayValue,
      timestamp: new Date()
    };
    setMessages(prev => [...prev, userMessage]);
    setIsLoading(true);
    
    const aiMessageId = (Date.now() + 1).toString();
    setStreamingMessageId(aiMessageId);
    setMessages(prev => [...prev, {
      id: aiMessageId,
      role: 'assistant',
      content: '.....',
      timestamp: new Date()
    }]);
    
    try {
      const response = await fetch(`/api/public-chat/${token}/stream`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'include',
        body: JSON.stringify({
          message: displayValue,
          sessionId: sessionIdRef.current,
          language: selectedLanguage !== 'auto' ? selectedLanguage : undefined,
          journeyId: activeJourneyId,
          conversationId: conversationIdRef.current
        })
      });
      
      if (!response.ok) throw new Error('Form submission failed');
      
      const reader = response.body?.getReader();
      const decoder = new TextDecoder();
      
      if (!reader) throw new Error('No response reader');
      
      let streamedContent = '';
      let buffer = '';
      
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        
        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split('\n');
        buffer = lines.pop() || '';
        
        for (const line of lines) {
          if (line.startsWith('data: ')) {
            const jsonStr = line.slice(6);
            if (jsonStr === '[DONE]') continue;
            
            try {
              const data = JSON.parse(jsonStr);
              if (data.type === 'content') {
                streamedContent += data.data;
                setMessages(prev => prev.map(msg => 
                  msg.id === aiMessageId ? { ...msg, content: streamedContent } : msg
                ));
              } else if (data.type === 'form_step') {
                const formStepData = typeof data.data === 'string' ? JSON.parse(data.data) : data.data;
                setActiveFormStep(formStepData);
              } else if (data.type === 'form_complete') {
                setActiveFormStep(null);
                setActiveJourneyId(null);
              } else if (data.type === 'final') {
                animateTyping(data.data, aiMessageId);
              }
            } catch (e) {
              console.error('Failed to parse SSE data:', e);
            }
          }
        }
      }
    } catch (error: any) {
      console.error('Form submission error:', error);
      toast({
        title: "Error",
        description: "Failed to submit form response",
        variant: "destructive"
      });
    } finally {
      setIsLoading(false);
      setStreamingMessageId(null);
    }
  };

  const handleKeyPress = (e: React.KeyboardEvent) => {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      sendMessage();
    }
  };

  const handleStarterSelect = (question: string) => {
    sendMessage(question);
  };

  const handleAppointmentSelect = async (slot: { date: string; time: string }) => {
    const confirmMessage = `I'd like to book the appointment on ${slot.date} at ${slot.time}`;
    await sendMessage(confirmMessage);
  };

  if (dataLoading) {
    return (
      <div className="min-h-screen w-full flex items-center justify-center bg-gradient-to-br from-purple-50 via-white to-blue-50 p-4">
        <div className="text-center w-full max-w-md mx-auto">
          <div className="w-16 h-16 border-4 border-purple-600 border-t-transparent rounded-full animate-spin mx-auto mb-4"></div>
          <p className="text-muted-foreground text-base">Loading chat...</p>
        </div>
      </div>
    );
  }

  if (error || !data) {
    return (
      <div className="min-h-screen w-full flex items-center justify-center bg-gradient-to-br from-purple-50 via-white to-blue-50 p-4">
        <Card className="max-w-md w-full mx-auto">
          <CardHeader>
            <div className="w-12 h-12 bg-destructive/10 rounded-full flex items-center justify-center mx-auto mb-4">
              <AlertCircle className="w-6 h-6 text-destructive" />
            </div>
            <CardTitle className="text-center">Chat Link Not Available</CardTitle>
            <CardDescription className="text-center">
              This chat link doesn't exist, has been disabled, or has expired
            </CardDescription>
          </CardHeader>
        </Card>
      </div>
    );
  }

  if (data.hasPassword && !isPasswordVerified) {
    return (
      <div className="min-h-screen w-full flex items-center justify-center bg-gradient-to-br from-gray-50 via-purple-50/30 to-blue-50/30 p-4">
        <Card className="max-w-md w-full mx-auto shadow-2xl">
          <CardHeader className="space-y-4">
            <div 
              className="w-16 h-16 rounded-full flex items-center justify-center mx-auto shadow-md"
              style={{ background: `linear-gradient(135deg, ${chatColor} 0%, ${chatColorEnd} 100%)` }}
            >
              <Lock className="w-8 h-8 text-white" />
            </div>
            <div className="text-center">
              <CardTitle className="text-2xl mb-2">{data.businessAccount.name}</CardTitle>
              <CardDescription className="text-base">
                This chat is password protected. Please enter the password to continue.
              </CardDescription>
            </div>
          </CardHeader>
          <div className="px-6 pb-6 space-y-4">
            <div className="space-y-2">
              <Input
                type="password"
                placeholder="Enter password..."
                value={passwordInput}
                onChange={(e) => setPasswordInput(e.target.value)}
                onKeyPress={handlePasswordKeyPress}
                disabled={isVerifyingPassword}
                className="text-base"
              />
              {passwordError && (
                <p className="text-sm text-destructive flex items-center gap-1">
                  <AlertCircle className="w-4 h-4" />
                  {passwordError}
                </p>
              )}
            </div>
            <Button
              onClick={verifyPassword}
              disabled={isVerifyingPassword || !passwordInput.trim()}
              className="w-full text-white"
              size="lg"
              style={{ background: `linear-gradient(135deg, ${chatColor} 0%, ${chatColorEnd} 100%)` }}
            >
              {isVerifyingPassword ? (
                <>
                  <Loader2 className="w-5 h-5 animate-spin mr-2" />
                  Verifying...
                </>
              ) : (
                "Continue to Chat"
              )}
            </Button>
          </div>
        </Card>
      </div>
    );
  }

  return (
    <div className="min-h-screen w-full flex items-center justify-center bg-gradient-to-br from-gray-50 via-purple-50/30 to-blue-50/30 p-4">
      <div className="w-full max-w-4xl h-[90vh] flex flex-col bg-white rounded-2xl border border-slate-200 shadow-2xl overflow-hidden relative">
        {/* Header */}
        <div 
          className="flex-shrink-0 border-b shadow-sm"
          style={{ background: `linear-gradient(135deg, ${chatColor} 0%, ${chatColorEnd} 100%)` }}
        >
          <div className="px-6 py-4 flex items-center gap-3">
            <div className="p-2 bg-white rounded-lg shadow-md overflow-hidden w-9 h-9 flex items-center justify-center">
              {data?.widgetSettings?.avatarType && data.widgetSettings.avatarType !== 'none' ? (
                <img 
                  src={data.widgetSettings.avatarType === 'custom' ? data.widgetSettings.avatarUrl : `/avatars/avatar-${data.widgetSettings.avatarType.replace('preset-', '')}.png`}
                  alt="AI Assistant"
                  className="w-full h-full object-cover"
                />
              ) : (
                <Sparkles className="w-5 h-5" style={{ color: chatColor }} />
              )}
            </div>
            <div className="flex-1">
              <h1 className="text-xl font-bold text-white drop-shadow-md">
                {data.businessAccount.name}
              </h1>
            </div>
            
            {/* Language Selector */}
            {languageSelectorEnabled && (
              <div className="relative" ref={languageDropdownRef}>
                <button
                  onClick={() => setIsLanguageDropdownOpen(!isLanguageDropdownOpen)}
                  className="flex items-center gap-1 px-2 py-1.5 bg-white/20 hover:bg-white/30 rounded-lg transition-colors text-white text-sm"
                >
                  <Globe className="w-4 h-4" />
                  <span>{LANGUAGE_CONFIG[selectedLanguage]?.flag || '🌐'}</span>
                  <ChevronDown className={`w-3 h-3 transition-transform ${isLanguageDropdownOpen ? 'rotate-180' : ''}`} />
                </button>
                
                {isLanguageDropdownOpen && (
                  <div className="absolute right-0 mt-2 w-56 bg-white rounded-lg shadow-xl border border-gray-200 py-1 z-50 max-h-80 overflow-y-auto">
                    {availableLanguages.map((langCode) => {
                      const lang = LANGUAGE_CONFIG[langCode];
                      if (!lang) return null;
                      return (
                        <button
                          key={langCode}
                          onClick={() => {
                            setSelectedLanguage(langCode);
                            setIsLanguageDropdownOpen(false);
                          }}
                          className={`w-full px-4 py-2 text-left hover:bg-gray-100 flex items-center gap-3 ${
                            selectedLanguage === langCode ? 'bg-gray-50' : ''
                          }`}
                        >
                          <span className="text-lg">{lang.flag}</span>
                          <div className="flex-1">
                            <div className="text-sm font-medium text-gray-900">{lang.name}</div>
                            <div className="text-xs text-gray-500">{lang.nativeName}</div>
                          </div>
                          {selectedLanguage === langCode && (
                            <div className="w-2 h-2 rounded-full" style={{ backgroundColor: chatColor }}></div>
                          )}
                        </button>
                      );
                    })}
                  </div>
                )}
              </div>
            )}
            
            {/* Menu Dropdown */}
            <div className="relative" ref={menuDropdownRef}>
              <button
                onClick={() => setIsMenuOpen(!isMenuOpen)}
                className="p-2 bg-white/20 hover:bg-white/30 rounded-lg transition-colors text-white"
              >
                <MoreVertical className="w-5 h-5" />
              </button>
              
              {isMenuOpen && (
                <div className="absolute right-0 mt-2 w-48 bg-white rounded-lg shadow-xl border border-gray-200 py-1 z-50">
                  <button
                    onClick={handleNewChat}
                    className="w-full px-4 py-2 text-left hover:bg-gray-100 flex items-center gap-3 text-gray-700"
                  >
                    <Plus className="w-4 h-4" />
                    <span>New Chat</span>
                  </button>
                  <button
                    onClick={handleOpenHistory}
                    className="w-full px-4 py-2 text-left hover:bg-gray-100 flex items-center gap-3 text-gray-700"
                  >
                    <History className="w-4 h-4" />
                    <span>Chat History</span>
                  </button>
                </div>
              )}
            </div>
          </div>
        </div>

        {/* Chat Messages */}
        <div 
          ref={messagesContainerRef}
          className="flex-1 overflow-y-auto bg-gradient-to-br from-slate-50/50 to-white"
        >
          <div className="px-6 py-6 space-y-6">
            {/* Featured Products Carousel */}
            {featuredProducts.length > 0 && userMessages.length === 0 && (
              <Suspense fallback={<div className="h-32 animate-pulse bg-gray-100 rounded-lg" />}>
                <ProductCarousel
                  products={featuredProducts}
                  title={featuredProductsTitle}
                  currencySymbol={currencySymbol}
                  chatColor={chatColor}
                />
              </Suspense>
            )}
            
            {/* Conversation Starters */}
            <ConversationStarters
              starters={conversationStarters}
              onSelect={handleStarterSelect}
              chatColor={chatColor}
              chatColorEnd={chatColorEnd}
              show={shouldShowStarters}
            />

            {/* Quick Browse Buttons */}
            {quickBrowseEnabled && quickBrowseButtons.length > 0 && userMessages.length === 0 && (
              <div className="flex flex-wrap gap-2 justify-center">
                {quickBrowseButtons.map((btn: { label: string; action: string }, idx: number) => (
                  <button
                    key={idx}
                    onClick={() => handleQuickBrowse(btn.action)}
                    className="px-4 py-2 rounded-full text-sm font-medium border transition-all hover:scale-105"
                    style={{ 
                      borderColor: chatColor,
                      color: chatColor,
                    }}
                  >
                    {btn.label}
                  </button>
                ))}
              </div>
            )}
            
            {messages.map((msg) => (
              <div key={msg.id} data-message-id={msg.id}>
                {msg.role === 'assistant' ? (
                  <div className={`flex gap-3 items-start ${(msg.products && msg.products.length > 0) || (msg.matchedProducts && msg.matchedProducts.length > 0) ? 'w-full' : 'max-w-[85%]'}`}>
                    <div 
                      className="flex-shrink-0 w-8 h-8 rounded-full flex items-center justify-center shadow-md overflow-hidden"
                      style={{ background: `linear-gradient(135deg, ${chatColor} 0%, ${chatColorEnd} 100%)` }}
                    >
                      {data?.widgetSettings?.avatarType && data.widgetSettings.avatarType !== 'none' ? (
                        <img 
                          src={data.widgetSettings.avatarType === 'custom' ? data.widgetSettings.avatarUrl : `/avatars/avatar-${data.widgetSettings.avatarType.replace('preset-', '')}.png`}
                          alt="AI Assistant"
                          className="w-full h-full object-cover"
                        />
                      ) : (
                        <Sparkles className={`w-4 h-4 text-white ${streamingMessageId === msg.id && msg.content === '.....' ? 'animate-spin' : ''}`} />
                      )}
                    </div>
                    <div className="flex-1 space-y-3">
                      <Card className="bg-white shadow-md border-slate-200">
                        <div className="p-4">
                          {msg.content === '.....' ? (
                            <TypingIndicator />
                          ) : (
                            <div className="text-slate-800 leading-relaxed prose prose-sm max-w-none prose-p:mb-2 prose-p:last:mb-0 prose-strong:font-semibold prose-em:italic">
                              <ReactMarkdown
                                remarkPlugins={[remarkGfm]}
                                components={{
                                  p: ({ children }) => <p className="mb-2 last:mb-0">{children}</p>,
                                  ul: ({ children }) => <ul className="mb-2 pl-4 list-disc">{children}</ul>,
                                  ol: ({ children }) => <ol className="mb-2 pl-4 list-decimal">{children}</ol>,
                                  li: ({ children }) => <li className="mb-1">{children}</li>,
                                  strong: ({ children }) => <strong className="font-semibold">{children}</strong>,
                                  em: ({ children }) => <em className="italic">{children}</em>,
                                }}
                              >
                                {msg.content}
                              </ReactMarkdown>
                            </div>
                          )}
                        </div>
                      </Card>
                      
                      {/* Appointment Calendar */}
                      {msg.appointmentSlots && (
                        <Suspense fallback={<div className="h-48 animate-pulse bg-gray-100 rounded-lg" />}>
                          <AppointmentCalendar
                            slots={msg.appointmentSlots.slots}
                            timezone={msg.appointmentSlots.timezone}
                            duration={msg.appointmentSlots.duration}
                            onSelect={handleAppointmentSelect}
                            chatColor={chatColor}
                          />
                        </Suspense>
                      )}
                      
                      {/* Products */}
                      {msg.products && msg.products.length > 0 && (
                        <ProductCard
                          products={msg.products}
                          currencySymbol={currencySymbol}
                          pagination={msg.pagination}
                          searchQuery={msg.searchQuery}
                          onCompareToggle={productComparisonEnabled ? handleCompareToggle : undefined}
                          compareProducts={compareProducts}
                        />
                      )}
                      
                      {/* Matched Products (from image search) */}
                      {msg.matchedProducts && msg.matchedProducts.length > 0 && (
                        <ProductCard
                          products={msg.matchedProducts}
                          currencySymbol={currencySymbol}
                          onCompareToggle={productComparisonEnabled ? handleCompareToggle : undefined}
                          compareProducts={compareProducts}
                        />
                      )}
                    </div>
                  </div>
                ) : (
                  <div className="flex justify-end">
                    <div className="max-w-[85%] space-y-2">
                      {msg.imageUrl && (
                        <div className="flex justify-end">
                          <img 
                            src={msg.imageUrl} 
                            alt="Uploaded" 
                            className="max-w-[200px] max-h-[200px] rounded-lg object-cover shadow-md"
                          />
                        </div>
                      )}
                      <div 
                        className="px-4 py-3 rounded-2xl shadow-md text-white"
                        style={{ background: `linear-gradient(135deg, ${chatColor} 0%, ${chatColorEnd} 100%)` }}
                      >
                        <p className="leading-relaxed whitespace-pre-wrap">{msg.content}</p>
                      </div>
                    </div>
                  </div>
                )}
              </div>
            ))}
            <div ref={messagesEndRef} />
          </div>
        </div>

        {/* Form Step UI */}
        {activeFormStep && (
          <Suspense fallback={<div className="h-24 animate-pulse bg-gray-100" />}>
            <FormStep
              step={activeFormStep}
              onSubmit={handleFormStepSubmit}
              isLoading={isLoading}
              chatColor={chatColor}
            />
          </Suspense>
        )}

        {/* Image Preview */}
        {imagePreviewUrl && (
          <div className="flex-shrink-0 border-t bg-gray-50 px-6 py-3">
            <div className="flex items-center gap-3">
              <div className="relative">
                <img 
                  src={imagePreviewUrl} 
                  alt="Selected" 
                  className="w-20 h-20 rounded-lg object-cover border"
                />
                <button
                  onClick={clearSelectedImage}
                  className="absolute -top-2 -right-2 w-6 h-6 bg-red-500 text-white rounded-full flex items-center justify-center hover:bg-red-600"
                >
                  <X className="w-4 h-4" />
                </button>
              </div>
              <Button
                onClick={uploadAndMatchImage}
                disabled={isUploadingImage}
                style={{ background: `linear-gradient(135deg, ${chatColor} 0%, ${chatColorEnd} 100%)` }}
                className="text-white"
              >
                {isUploadingImage ? (
                  <>
                    <Loader2 className="w-4 h-4 animate-spin mr-2" />
                    Searching...
                  </>
                ) : (
                  <>
                    <ImageIcon className="w-4 h-4 mr-2" />
                    Find Similar Products
                  </>
                )}
              </Button>
            </div>
          </div>
        )}

        {/* Input Area */}
        {!activeFormStep && (
          <div className="flex-shrink-0 border-t bg-white shadow-lg">
            <div className="px-6 py-4">
              <div className="flex gap-3 items-center">
                {/* Visual Search Button */}
                {visualSearchEnabled && (
                  <>
                    <input
                      ref={fileInputRef}
                      type="file"
                      accept="image/*"
                      onChange={handleImageSelect}
                      className="hidden"
                    />
                    <button
                      onClick={() => fileInputRef.current?.click()}
                      className="p-2 rounded-lg border border-gray-300 hover:bg-gray-100 transition-colors"
                      title="Search with image"
                    >
                      <Camera className="w-5 h-5 text-gray-600" />
                    </button>
                  </>
                )}
                
                <Input
                  ref={inputRef}
                  placeholder="Ask me anything..."
                  value={message}
                  onChange={(e) => setMessage(e.target.value)}
                  onKeyPress={handleKeyPress}
                  readOnly={isLoading}
                  className="flex-1 text-base border-slate-300 focus:border-purple-500"
                />
                <Button
                  onClick={() => sendMessage()}
                  disabled={isLoading || !message.trim()}
                  size="lg"
                  className="text-white shadow-md"
                  style={{ background: `linear-gradient(135deg, ${chatColor} 0%, ${chatColorEnd} 100%)` }}
                >
                  {isLoading ? (
                    <Loader2 className="w-5 h-5 animate-spin" />
                  ) : (
                    <Send className="w-5 h-5" />
                  )}
                </Button>
              </div>
            </div>
          </div>
        )}

        {/* Product Comparison Floating Button */}
        {productComparisonEnabled && compareProducts.size > 0 && !showComparisonView && (
          <button
            onClick={() => setShowComparisonView(true)}
            className="absolute bottom-24 right-6 flex items-center gap-2 px-4 py-3 rounded-full shadow-lg text-white font-medium transition-all hover:scale-105"
            style={{ background: `linear-gradient(135deg, ${chatColor} 0%, ${chatColorEnd} 100%)` }}
          >
            <Scale className="w-5 h-5" />
            Compare ({compareProducts.size})
          </button>
        )}

        {/* Product Comparison View */}
        {showComparisonView && (
          <Suspense fallback={<div className="fixed inset-0 bg-black/50 flex items-center justify-center"><Loader2 className="w-8 h-8 animate-spin text-white" /></div>}>
            <ProductComparisonView
              products={allProducts.filter(p => compareProducts.has(p.id))}
              currencySymbol={currencySymbol}
              onClose={() => setShowComparisonView(false)}
              onRemove={(productId) => {
                setCompareProducts(prev => {
                  const next = new Set(prev);
                  next.delete(productId);
                  return next;
                });
              }}
              chatColor={chatColor}
            />
          </Suspense>
        )}

        {/* Conversation History Panel */}
        {isHistoryPanelOpen && (
          <div className="absolute inset-0 z-50 flex">
            <div 
              className="flex-1 bg-black/50"
              onClick={() => setIsHistoryPanelOpen(false)}
            />
            <div className="w-80 bg-white shadow-2xl flex flex-col">
              <div 
                className="px-4 py-3 border-b flex items-center justify-between"
                style={{ background: `linear-gradient(135deg, ${chatColor} 0%, ${chatColorEnd} 100%)` }}
              >
                <h3 className="font-semibold text-white">Chat History</h3>
                <button
                  onClick={() => setIsHistoryPanelOpen(false)}
                  className="p-1 hover:bg-white/20 rounded text-white"
                >
                  <X className="w-5 h-5" />
                </button>
              </div>
              <div className="flex-1 overflow-y-auto">
                {isLoadingConversations ? (
                  <div className="flex items-center justify-center py-8">
                    <Loader2 className="w-6 h-6 animate-spin text-gray-400" />
                  </div>
                ) : conversationsList.length === 0 ? (
                  <div className="text-center py-8 text-gray-500">
                    <History className="w-12 h-12 mx-auto mb-2 opacity-50" />
                    <p>No previous conversations</p>
                  </div>
                ) : (
                  <div className="divide-y">
                    {conversationsList.map((conv) => (
                      <button
                        key={conv.id}
                        onClick={() => handleLoadConversation(conv.id)}
                        className="w-full px-4 py-3 text-left hover:bg-gray-50 transition-colors"
                      >
                        <p className="text-sm font-medium text-gray-900 truncate">{conv.preview}</p>
                        <p className="text-xs text-gray-500 mt-1">
                          {new Date(conv.timestamp).toLocaleDateString()} · {conv.messageCount} messages
                        </p>
                      </button>
                    ))}
                  </div>
                )}
              </div>
            </div>
          </div>
        )}

        {/* Voice Mode */}
        {voiceModeEnabled && isVoiceModeOpen && (
          <Suspense fallback={<div className="fixed inset-0 bg-black/50 flex items-center justify-center"><Loader2 className="w-8 h-8 animate-spin text-white" /></div>}>
            <VoiceMode
              onClose={() => setIsVoiceModeOpen(false)}
              onSendMessage={sendMessage}
              chatColor={chatColor}
            />
          </Suspense>
        )}

        {/* Urgency Offer Widget */}
        {activeOffer && (
          <UrgencyOfferWidget
            offer={activeOffer}
            onRedeem={redeemOffer}
            onDismiss={dismissOffer}
            onAcknowledge={acknowledgeRedemption}
            chatColor={chatColor}
          />
        )}
      </div>
    </div>
  );
}
